import assert from 'node:assert/strict';
import {test} from 'node:test';
import {buildSections, type Sources} from '../tab-search/sections.ts';
import type {Item} from '../tab-search/items.ts';
import {translator, type Text} from '../tab-search/strings.ts';
import type {CommandContext} from '../tab-search/context.ts';
import {t} from '../strings/t.ts';
import {candidateFeatures} from '../search/candidates.ts';
import {prepareQuery, scoreLexical} from '../search/lexical.ts';
import {neutralLedger} from '../search/ledger.ts';
import {decideAskRouting, scoreCandidate} from '../search/ranker.ts';
import {launcherResults, type LauncherData, type LauncherResult} from './launcher.ts';

type BrowserItem = Extract<
  Item,
  {kind: 'aux-command' | 'aux-logical-tab' | 'aux-space' | 'open-tab' | 'bookmark' | 'history' | 'chat' | 'aux-navigate' | 'aux-settings' | 'aux-answer'}
>;

const browserKinds = new Set([
  'aux-command',
  'aux-logical-tab',
  'aux-space',
  'open-tab',
  'bookmark',
  'history',
  'chat',
  'aux-settings',
  'aux-navigate',
  'aux-answer',
]);
const isBrowserItem = (item: Item): item is BrowserItem => browserKinds.has(item.kind);

function legacyKindOf(item: BrowserItem): string | undefined {
  if (item.id.startsWith('routine:')) return t('Routine');
  switch (item.kind) {
    case 'aux-command': return t('Command');
    case 'aux-logical-tab':
    case 'open-tab': return t('Tab');
    case 'aux-space': return t('Space');
    case 'bookmark': return t('Bookmark');
    case 'history': return t('History');
    case 'chat': return t('Chat');
    case 'aux-settings': return t('Settings');
    case 'aux-navigate': return t('Web page');
    case 'aux-answer': return t('Answer');
  }
  return undefined;
}

const ASKING = /^(how|what|why|when|where|who|whom|whose|which|is|are|am|was|were|do|does|did|can|could|should|would|will|shall|may|might|explain|write|summari[sz]e|tell|help|make|create|draft|compare|translate|plan|give|show me|find me)\b/i;
function legacyAsksAux(query: string): boolean {
  const text = query.trim();
  const words = text.split(/\s+/).filter(Boolean).length;
  return /[?？؟]$|^¿/u.test(text) || words >= 4 || (words >= 2 && ASKING.test(text));
}

function legacyScoreName(name: string, needle: string): number {
  if (name === needle) return 6;
  if (name.startsWith(needle)) return 5;
  if (name.split(/[^\p{L}\p{N}]+/u).some(word => word.startsWith(needle))) return 4;
  if (name.includes(needle)) return 3;
  if (needle.length < 2 || /\s/u.test(needle)) return 0;
  let i = 0;
  for (const letter of name) if (letter === needle[i] && ++i === needle.length) return 1;
  return 0;
}
const legacyMatchScore = (title: string, query: string) => legacyScoreName(title.toLocaleLowerCase(), query.toLocaleLowerCase());

function legacyRankedScore(item: {id: string; kind: string; title: string; subtitle?: string; url?: string}, lexical: ReturnType<typeof scoreLexical>, data: LauncherData, prepared: ReturnType<typeof prepareQuery>): number {
  return scoreCandidate(candidateFeatures({
    item,
    lexical,
    preparedQuery: prepared,
    surface: 'mini',
    ledger: data.ledger,
    semanticScores: data.semanticScores,
    intentProbs: data.signals?.available ? data.signals.intentProbs : undefined,
    invokingApp: data.context?.invokingApp,
    now: Date.now(),
  }), 'mini', data.ledger?.deltaWeights);
}

function legacyBrowserCatalog(sources: Sources, text: Text): BrowserItem[] {
  return (['actions', 'tabs'] as const).flatMap(scope =>
    buildSections('', {...sources, scope}, text).flatMap(section => section.items.filter(isBrowserItem)));
}

function legacyLauncherResults(raw: string, data: LauncherData, extensionId: string, text: Text): LauncherResult[] {
  const query = raw.trim();
  if (!query) return [];
  const preparedQuery = prepareQuery(query);
  const sources: Sources = {
    ...data,
    tabs: data.tabs ?? [],
    bookmarks: data.bookmarks ?? [],
    history: data.history ?? [],
    chats: data.chats,
    context: data.context,
    extensionId,
    closed: [],
    extensions: [],
    now: Date.now(),
  };
  const choices = new Map<string, {row: LauncherResult; score: number; tier: number}>();
  const add = (row: LauncherResult, score: number, tier = 0) => {
    if (score && (choices.get(row.id)?.score ?? 0) < score) choices.set(row.id, {row, score, tier});
  };
  const addBrowser = (item: BrowserItem, score: number, scoredLexical?: ReturnType<typeof scoreLexical>) => {
    if (item.id === 'aux-command:ask-aux' || !score) return;
    const lexical = scoredLexical ?? scoreLexical(query, {title: item.title, subtitle: item.subtitle, url: 'url' in item ? item.url : undefined});
    const ranked = item.kind === 'aux-answer' || item.kind === 'aux-navigate' ? score : legacyRankedScore({...item, url: 'url' in item ? item.url : undefined}, lexical, data, preparedQuery);
    add(
      {
        id: item.id,
        title: item.title,
        detail: item.subtitle,
        verb: item.actionLabel ?? t('Open'),
        kind: legacyKindOf(item),
        icon: item.faviconUrl,
        choice: {kind: 'browser', item, context: data.context},
      },
      Math.max(score >= 8 ? score : 0, ranked),
      lexical.tier,
    );
  };
  const catalogued = new Set<string>();
  if (data.context) {
    for (const item of legacyBrowserCatalog(sources, text)) {
      const lexical = scoreLexical(query, {title: item.title, subtitle: item.subtitle, url: 'url' in item ? item.url : undefined});
      const score = lexical.tier || ((data.semanticScores?.get(item.id) ?? 0) >= 0.45 ? 1 : 0);
      if (score && item.kind !== 'aux-answer' && item.kind !== 'aux-navigate') catalogued.add(item.id);
      addBrowser(item, score, lexical);
    }
  }
  for (const item of buildSections(query, sources, text).flatMap(section => section.items)) {
    if (!isBrowserItem(item)) continue;
    if (item.kind === 'aux-answer') addBrowser(item, 10);
    else if (item.kind === 'aux-navigate') {
      if (item.opensAddress) addBrowser(item, 8);
    } else if (data.context && !catalogued.has(item.id)) addBrowser(item, legacyMatchScore(item.title, query) || 2);
  }
  if (!data.context) {
    const url = URL.parse(query.includes('://') ? query : 'https://' + query);
    if (url && ['https:', 'http:'].includes(url.protocol) && (query.includes('://') || url.hostname.includes('.')) && !/\s/u.test(query))
      addBrowser({kind: 'aux-navigate', id: 'aux-navigate', title: query, text: url.href, opensAddress: true, actionLabel: t('Open')}, 8);
  }
  for (const routine of data.routines ?? []) addBrowser(routine, legacyMatchScore(routine.title, query));
  if (data.apps) {
    const titles = new Set<string>();
    const duplicates = new Set<string>();
    for (const app of data.apps) {
      if (titles.has(app.title)) duplicates.add(app.title);
      titles.add(app.title);
    }
    for (const item of data.apps) {
      const row: LauncherResult = {
        id: 'app:' + item.path, title: item.title, verb: t('Open'), kind: t('Application'), icon: item.icon, choice: {kind: 'local', item},
        detail: duplicates.has(item.title) ? item.path.slice(0, item.path.lastIndexOf('/')) || '/' : undefined,
      };
      const lexical = scoreLexical(query, {title: item.title, path: item.path});
      if (lexical.tier === 0 && (data.semanticScores?.get(row.id) ?? 0) < 0.45) continue;
      add(row, legacyRankedScore({id: row.id, kind: 'app', title: row.title, subtitle: row.detail}, lexical, data, preparedQuery), lexical.tier);
    }
  }
  for (const item of data.files ?? []) {
    const fileRow: LauncherResult = {
      id: 'file:' + item.path, title: item.title, detail: item.path.slice(0, item.path.lastIndexOf('/')) || '/',
      verb: t('Open'), kind: t('File'), choice: {kind: 'local', item},
    };
    const lexical = scoreLexical(query, {title: item.title, subtitle: item.path});
    add(fileRow, legacyRankedScore({id: fileRow.id, kind: 'file', title: item.title, subtitle: item.path}, lexical, data, preparedQuery) || 2, lexical.tier);
  }
  const rows = [...choices.values()]
    .sort((a, b) => legacyPrimaryResultPriority(b.row) - legacyPrimaryResultPriority(a.row) || b.score - a.score || a.row.title.length - b.row.title.length || a.row.title.localeCompare(b.row.title))
    .map(each => each.row);
  const ask: LauncherResult = {id: 'ask', title: t('Ask Aux'), verb: t('Send'), choice: {kind: 'ask'}};
  const isFound = legacyPrimaryResultPriority(rows[0]) > 0;
  const topLocalLexicalTier = Math.max(0, ...[...choices.values()].map(choice => choice.tier));
  const opens = rows.some(row => row.choice.kind === 'browser' && row.choice.item.kind === 'aux-navigate' && row.choice.item.opensAddress);
  const hasAnswer = rows.some(row => row.choice.kind === 'browser' && row.choice.item.kind === 'aux-answer');
  const route = data.signals?.available
    ? decideAskRouting({
        surface: 'mini',
        intentProbs: data.signals.intentProbs,
        pageAvailable: data.context?.contextActions?.pageAvailable ?? false,
        topLocalLexicalTier,
        hasQuickAnswer: hasAnswer,
        opensAddress: opens,
        askBias: data.ledger?.askBias.mini,
      })
    : 'none';
  const leads = !isFound && topLocalLexicalTier < 5 && (legacyAsksAux(query) || route !== 'none');
  return leads ? [ask, ...rows] : [...rows, ask];
}

function legacyPrimaryResultPriority(row: LauncherResult | undefined): number {
  if (row?.choice.kind !== 'browser') return 0;
  const item = row.choice.item;
  if (item.kind === 'aux-answer') return 2;
  return item.kind === 'aux-navigate' && item.opensAddress ? 1 : 0;
}

const canonical = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical((value as Record<string, unknown>)[key])]));
};
const comparable = (rows: LauncherResult[]) => rows.map(row => ({
  ...row,
  choice: row.choice.kind === 'browser' ? {...row.choice, context: row.choice.context ? 'context' : undefined} : row.choice,
}));
const bytes = (rows: LauncherResult[]) => JSON.stringify(canonical(comparable(rows)));

const FIXED_NOW = Date.UTC(2026, 11, 3, 12, 0, 0);
function withFixedNow<T>(run: () => T): T {
  const now = Date.now;
  Date.now = () => FIXED_NOW;
  try {
    return run();
  } finally {
    Date.now = now;
  }
}
function assertSameRows(data: LauncherData, query: string, text: Text, extensionId = 'ext') {
  const expected = withFixedNow(() => legacyLauncherResults(query, data, extensionId, text));
  const actual = withFixedNow(() => launcherResults(query, data, extensionId, text));
  if (bytes(actual) !== bytes(expected)) {
    assert.deepEqual(actual.map(row => row.id), expected.map(row => row.id), query);
    assert.equal(bytes(actual), bytes(expected), query);
  }
}

const text = translator(() => '');
const baseOrganization = {
  activeSpaceId: 'alpha',
  ownerGeneration: 'diff',
  revision: '1',
  spaces: [] as {id: string; title: string; order: string}[],
  tabs: [] as {id: string; title: string; url: string; spaceId: string; pinned: boolean; nativeTabId: number}[],
};
const makeContext = (more: Partial<CommandContext> = {}): CommandContext => ({
  success: true,
  paletteDocumentId: 'mini',
  mode: 'commands',
  generation: 'diff',
  nativeInput: {active: false},
  windowId: 2,
  activeTabId: 10_000,
  windowTabIds: undefined,
  incognito: false,
  commands: [],
  organization: {...baseOrganization, tabs: [], spaces: []},
  ...more,
});

test('the optimized launcher is byte-identical on catalog edges', () => {
  const logical = Array.from({length: 150}, (_, index) => ({
    id: 'logical' + index,
    title: index === 120 ? 'Cap Needle beyond the first page' : `Workspace document ${index} quarterly planning`,
    url: `https://example${index % 20}.test/docs/${index}`,
    spaceId: 'alpha',
    pinned: false,
    nativeTabId: 1000 + index,
  }));
  const context = makeContext({
    commands: [
      {id: 'project-notes', commandId: 900, title: 'Open', enabled: true},
      {id: 'new-tab', commandId: 34, title: 'New Tab', enabled: true},
      {id: 'split-now', commandId: 34132, title: 'Split original title', enabled: true},
    ],
    organization: {...baseOrganization, tabs: logical, spaces: [{id: 'beta', title: 'Research', order: '1'}]},
  });
  const signals = {available: true as const, intentProbs: [0.02, 0.02, 0.05, 0.04, 0.85, 0.02] as [number, number, number, number, number, number], vectorSq8: '', scale: 0};
  const data: LauncherData = {
    context,
    signals,
    tabs: Array.from({length: 130}, (_, index) => ({
      id: index + 1,
      windowId: 2,
      title: index === 115 ? 'Native Cap Needle' : `Native page ${index} research notes`,
      url: `https://native${index % 20}.test/articles/${index}`,
      index,
    })),
    bookmarks: [{id: 'bookmark', title: 'Cap Needle Bookmark', url: 'https://bookmark.test/cap', dateAdded: FIXED_NOW - 1000}],
    history: [{id: 'visit', title: 'Cap Needle Visit', url: 'https://history.test/cap', lastVisitTime: FIXED_NOW - 2000}],
    chats: {accountId: 1, recent: [], found: [{id: 'chat', title: 'Cap Needle Chat', updatedAt: FIXED_NOW - 3000}]},
    apps: [{kind: 'app', key: 'app', title: 'Cap Needle.app', path: '/Applications/Cap Needle.app'}],
    files: [{kind: 'file', key: 'file', title: 'Cap Needle.txt', path: '/Documents/Cap Needle.txt'}],
    routines: [{id: 'routine:cap', kind: 'aux-settings', title: 'Cap Routine', subtitle: 'Routine', url: 'aux://settings/routines/cap'}],
  };
  for (const query of ['cap needle', 'project', 'hotkeys', 'split', 'zzzz-no-match', 'workspace document', 'Native Cap', 'research']) assertSameRows(data, query, text);
});

function randomFixture(seed: number): {data: LauncherData; queries: string[]} {
  let state = seed >>> 0 || 1;
  const random = () => (state = (state * 1664525 + 1013904223) >>> 0) / 0x100000000;
  const pick = <T>(values: readonly T[]) => values[Math.floor(random() * values.length)]!;
  const logicalCount = pick([0, 2, 49, 50, 51, 99, 100, 101, 140, 200] as const);
  const nativeCount = pick([0, 1, 20, 49, 50, 51, 120, 200] as const);
  const words = ['photo', 'workspace', 'document', 'résumé', 'project', 'needle', 'settings', 'launch', 'notes', 'camelCase'];
  const title = (prefix: string, index: number) => `${prefix} ${pick(words)} ${index} ${pick(words)} ${index % 7 === 0 ? 'Zebra' : 'planning'}`;
  const logical = Array.from({length: logicalCount}, (_, index) => ({
    id: 'logical' + index,
    title: index === 120 && seed % 2 ? 'overflow needle target' : title('Logical', index),
    url: `https://logical${index % 30}.test/path/${index}/${pick(words)}`,
    spaceId: index % 9 === 0 ? 'beta' : 'alpha',
    pinned: index % 17 === 0,
    nativeTabId: 1000 + index,
  }));
  const tabs = Array.from({length: nativeCount}, (_, index) => ({
    id: index + 1,
    windowId: 2,
    title: index === 115 && seed % 3 === 0 ? 'native overflow needle' : title('Native', index),
    url: `https://native${index % 30}.test/path/${index}/${pick(words)}`,
    index,
  }));
  const context = makeContext({
    mode: pick(['commands', 'commands', 'commands', 'tabs', 'new-tab', 'navigate'] as const),
    commands: [
      {id: 'project-notes', commandId: 900, title: 'Open', enabled: true},
      {id: 'new-tab', commandId: 34, title: 'New Tab', enabled: true},
      {id: 'disabled-hit', commandId: 901, title: 'needle disabled', enabled: false},
      ...(seed % 2 ? [{id: 'split-now', commandId: 34132, title: 'Split original title', enabled: true}] : []),
    ],
    organization: {
      activeSpaceId: 'alpha',
      ownerGeneration: 'diff',
      revision: '1',
      spaces: Array.from({length: seed % 4}, (_, index) => ({id: 'space' + index, title: `${pick(words)} space ${index}`, order: String(index)})),
      tabs: logical,
    },
    contextActions: {pageAvailable: seed % 2 === 0, selectedAvailable: seed % 3 === 0, selectedCount: seed % 3},
  });
  const apps = Array.from({length: seed % 5}, (_, index) => ({kind: 'app' as const, key: 'app' + index, title: title('App', index), path: `/Applications/App${index}.app`}));
  const files = Array.from({length: seed % 4}, (_, index) => ({kind: 'file' as const, key: 'file' + index, title: title('File', index), path: `/Documents/File${index}.txt`}));
  const bookmarks = Array.from({length: seed % 3}, (_, index) => ({id: 'bookmark' + index, title: title('Bookmark', index), url: `https://bookmark${index}.test/`, dateAdded: FIXED_NOW - index * 1000}));
  const history = Array.from({length: seed % 3}, (_, index) => ({id: 'visit' + index, title: title('Visit', index), url: `https://visit${index}.test/`, lastVisitTime: FIXED_NOW - index * 2000}));
  const semanticScores = new Map<string, number>();
  if (seed % 2) semanticScores.set('aux-command:project-notes', 0.7);
  if (logicalCount > 120 && seed % 3) semanticScores.set('aux-logical-tab:logical120', 0.72);
  if (apps.length) semanticScores.set('app:/Applications/App0.app', 0.68);
  const ledger = neutralLedger();
  if (seed % 4 === 0) {
    ledger.items['aux-command:project-notes'] = {score: 3, updatedAt: FIXED_NOW - 1000, count: 2};
    ledger.prefixes.project = {'aux-command:project-notes': 1};
  }
  const signals = seed % 3 === 0
    ? {available: true as const, intentProbs: [0.05, 0.04, 0.2, 0.06, 0.6, 0.05] as [number, number, number, number, number, number], vectorSq8: '', scale: 0}
    : {available: false as const};
  return {
    data: {
      context,
      tabs,
      apps,
      files,
      bookmarks,
      history,
      chats: {accountId: 1, recent: [], found: [{id: 'chat' + seed, title: title('Chat', seed % 20), updatedAt: FIXED_NOW - 4000}]},
      routines: [{id: 'routine:' + seed, kind: 'aux-settings', title: title('Routine', seed % 10), subtitle: 'Routine', url: 'aux://settings/routines/' + seed}],
      semanticScores,
      ledger,
      signals,
    },
    queries: ['needle', 'project', 'zzzz-no-match', pick(['photo', 'workspace', 'résumé', 'camel', 'settings', 'native overflow', 'overflow needle'] as const)],
  };
}

test('the optimized launcher is byte-identical across randomized catalogs and providers', () => {
  for (let seed = 1; seed <= 120; seed++) {
    const {data, queries} = randomFixture(seed);
    for (const query of queries) assertSameRows(data, query, text, 'ext' + (seed % 3));
  }
});

test('the prepared browser catalog invalidates with replacement tab snapshots', () => {
  const context = makeContext({
    organization: {
      ...baseOrganization,
      spaces: [],
      tabs: [{id: 'logical-old', title: 'Alpha logical', url: 'https://alpha.test/logical', spaceId: 'alpha', pinned: false, nativeTabId: 100}],
    },
  });
  const data: LauncherData = {context, tabs: [{id: 1, windowId: 2, title: 'Alpha native', url: 'https://alpha.test/native'}]};
  assert.deepEqual(launcherResults('beta', data, 'ext', text).map(row => row.id), ['ask']);
  context.organization!.tabs = [{id: 'logical-new', title: 'Beta logical', url: 'https://beta.test/logical', spaceId: 'alpha', pinned: false, nativeTabId: 101}];
  data.tabs = [{id: 2, windowId: 2, title: 'Beta native', url: 'https://beta.test/native'}];
  const rows = launcherResults('beta', data, 'ext', text).map(row => row.id);
  assert.ok(rows.includes('aux-logical-tab:logical-new'));
  assert.ok(rows.includes('open-tab:2'));
  assert.ok(!rows.includes('aux-logical-tab:logical-old'));
  assert.ok(!rows.includes('open-tab:1'));
});

test('the optimized launcher is byte-identical without a browser context', () => {
  const data: LauncherData = {
    apps: [
      {kind: 'app', key: 'a', title: 'Photo Booth', path: '/Applications/Photo Booth.app'},
      {kind: 'app', key: 'b', title: 'git.example', path: '/Applications/git.example.app'},
      {kind: 'app', key: 'c', title: 'Duplicate', path: '/Applications/Duplicate.app'},
      {kind: 'app', key: 'd', title: 'Duplicate', path: '/Users/test/Applications/Duplicate.app'},
    ],
    files: [{kind: 'file', key: 'f', title: 'photo notes.txt', path: '/Documents/photo notes.txt'}],
    bookmarks: [{id: 'b', title: 'Photo bookmark', url: 'https://photo.test/', dateAdded: FIXED_NOW}],
    history: [{id: 'h', title: 'Photo visit', url: 'https://photo.test/visit', lastVisitTime: FIXED_NOW}],
    chats: {accountId: 1, recent: [], found: [{id: 'c', title: 'Photo chat', updatedAt: FIXED_NOW}]},
  };
  for (const query of ['photo', 'git.example', 'example.com/page', '18 × 24', 'how do I edit photos', 'duplicate', 'zzzz']) assertSameRows(data, query, text);
});
