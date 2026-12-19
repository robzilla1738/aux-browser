// The Mini launcher preview: the real launcher component over a local stand-in, for visual acceptance only.
import '../../tokens/tokens.css';
import '../../kit/kit.css';
import '../popup.css';
import {useMemo, useState} from 'react';
import {createRoot} from 'react-dom/client';
import {launcherResults, openingResults, type LauncherHost} from '../launcher.ts';
import {widgetStandIn} from '../../settings/preview/widgets.ts';
import {widgetFixture} from '../../widgets/fixture.ts';
import {Launcher} from '../Launcher.tsx';
import {translator} from '../../tab-search/strings.ts';
import type {CommandContext} from '../../tab-search/context.ts';
import safariIcon from '../../setup/icons/safari.png?url';
import firefoxIcon from '../../setup/icons/firefox.png?url';
import {applyPreviewDirection} from '../../strings/dir.ts';
import {builtInAiCommands, defaultQuicklinks, type Clip} from '../library.ts';

applyPreviewDirection();
const params = new URLSearchParams(location.search);
const initialQuery = params.get('q') ?? 'firefox browser';
const scheme = params.get('scheme') ?? 'light';
document.documentElement.dataset.auxScheme = scheme;

const zeroVector = btoa(String.fromCharCode(...new Array(384).fill(0)));
const context = {
  success: true,
  paletteDocumentId: 'preview',
  mode: 'commands',
  generation: 'preview',
  nativeInput: {active: false},
  windowId: 1,
  activeTabId: 1,
  incognito: false,
  commands: [],
  contextActions: {pageAvailable: false, selectedAvailable: false, selectedCount: 0},
  organization: {ownerGeneration: 'o', revision: '1', activeSpaceId: 'home', spaces: [], tabs: []},
} as CommandContext;
const tabs = [
  ['Aux', 'https://withaux.com/', true],
  ['Pull requests · Aux', 'https://github.com/pulls', false],
  ['Linear · Inbox', 'https://linear.app/inbox', false],
  ['Figma · Launcher', 'https://www.figma.com/design/launcher', false],
  ['Hacker News', 'https://news.ycombinator.com/', false],
].map(([title, url, active], index) => ({id: 10 + index, windowId: 1, index, title: title as string, url: url as string, active: active as boolean, lastAccessed: Date.now() - index * 90_000}));
const apps = [
  {kind: 'app' as const, key: 'firefox', title: 'Firefox', path: '/Applications/Firefox.app', icon: firefoxIcon},
  {kind: 'app' as const, key: 'safari', title: 'Safari', path: '/Applications/Safari.app', icon: safariIcon},
];
const files = [
  {kind: 'file' as const, key: 'notes', title: 'Firefox notes.md', path: '/Users/demo/Documents/Firefox notes.md'},
];

// Mini's own views (clipboard history, snippets, quicklinks, AI, scripts, system, note) over sample data.
const minute = 60_000;
const clips: Clip[] = [
  {id: 'c1', kind: 'text', text: 'Let’s move the launch review to Thursday at 2.', preview: 'Let’s move the launch review to Thursday at 2.', lines: 1, chars: 46, app: 'com.tinyspeck.slackmacgap', appName: 'Slack', at: Date.now() - 2 * minute, firstAt: Date.now() - 2 * minute, copies: 1},
  {id: 'c2', kind: 'link', text: 'https://github.com/octocat/aux/pulls', preview: 'https://github.com/octocat/aux/pulls', lines: 1, chars: 41, appName: 'Aux', at: Date.now() - 14 * minute, firstAt: Date.now() - 3 * 60 * minute, copies: 3, pinned: true},
  {id: 'c3', kind: 'color', text: '#4F7CFF', preview: '#4F7CFF', lines: 1, chars: 7, appName: 'Figma', at: Date.now() - 50 * minute, firstAt: Date.now() - 50 * minute, copies: 1},
  {id: 'c4', kind: 'text', text: 'pnpm --filter agent-extension test\nnode build/catalog-additions.mjs', preview: 'pnpm --filter agent-extension test', lines: 2, chars: 66, appName: 'Ghostty', at: Date.now() - 5 * 60 * minute, firstAt: Date.now() - 5 * 60 * minute, copies: 2},
  {id: 'c5', kind: 'files', text: '/Users/demo/Desktop/Launch deck.key', preview: 'Launch deck.key', lines: 1, chars: 0, files: ['/Users/demo/Desktop/Launch deck.key'], appName: 'Finder', at: Date.now() - 26 * 60 * minute, firstAt: Date.now() - 26 * 60 * minute, copies: 1},
  {id: 'c6', kind: 'image', text: '512 × 512', preview: '512 × 512', width: 512, height: 512, lines: 0, chars: 0, appName: 'Preview', at: Date.now() - 27 * 60 * minute, firstAt: Date.now() - 27 * 60 * minute, copies: 1},
];
let note = 'Ideas for Friday:\n- Clipboard history pinning\n- Snippet keywords';
const power = {
  load: async () => ({
    library: {quicklinks: defaultQuicklinks(), snippets: [{id: 's1', name: 'Email signature', keyword: 'sig', text: 'Best,\nRobin'}, {id: 's2', name: 'Meeting link', keyword: 'meet', text: 'https://meet.example.com/robin'}], aiCommands: builtInAiCommands()},
    scripts: [{path: '/Users/demo/Scripts/say-hello.sh', title: 'Say Hello', mode: 'compact' as const, packageName: 'Demo', icon: '👋', needsConfirmation: false, arguments: [{placeholder: 'Name', optional: false, secure: false, percentEncoded: false}]}],
    system: true,
    clipboard: true,
  }),
  changes: () => () => {},
  clips: async (text: string) => clips.filter(clip => clip.text.toLowerCase().includes(text.toLowerCase())),
  pasteClip: async () => ({pasted: true as const}),
  copyClip: async () => ({}),
  pinClip: async (id: string, pinned: boolean) => void clips.forEach(clip => (clip.id === id ? (clip.pinned = pinned) : undefined)),
  removeClip: async (id: string) => void clips.splice(clips.findIndex(clip => clip.id === id), 1),
  clearClips: async () => void clips.splice(0, clips.length, ...clips.filter(clip => clip.pinned)),
  pasteText: async () => ({pasted: true as const}),
  selection: async () => ({appName: 'Notes', selectedText: 'their going to the meeting tomorow'}),
  lastCopied: async () => clips[0]!.text,
  clipDetail: async (id: string) => ({text: clips.find(clip => clip.id === id)?.text ?? '', ...(id === 'c6' ? {thumbnail: safariIcon} : {})}),
  clipImage: async () => new File([await (await fetch(safariIcon)).blob()], 'Clipboard.png', {type: 'image/png'}),
  system: async () => ({ok: true as const}),
  runScript: async (_path: string, args: string[]) => ({ok: true, exitCode: 0, timedOut: false, mode: 'fullOutput' as const, output: 'Hello, ' + (args[0] || 'there') + '!', last: 'Hello!', durationMs: 120}),
  readNote: async () => note,
  writeNote: async (next: string) => void (note = next),
  openAddress: async () => {},
  openSettings: async () => {},
};

const widgetAnswer = widgetStandIn(false, widgetFixture().widgets);
function Preview() {
  const [query, setQuery] = useState(initialQuery);
  const host = useMemo(() => ({
    power,
    ...(params.has('widgets') && {widgets: {loadDaemon: async () => ({binding:async () => ({accountId: 1}), query:async (path: string, input:Record<string,unknown>)=>widgetAnswer(path,input), mutate:async (path: string, input:Record<string,unknown>)=>widgetAnswer(path,input)}), open:()=>{}}}),
    rows: (text: string, data: Parameters<LauncherHost['rows']>[1]) => launcherResults(text, data, 'preview', translator(() => '')),
    opening: (data: Parameters<LauncherHost['opening']>[0]) => openingResults(data, 'preview', translator(() => '')),
    load: async publish => publish({context, apps, tabs}),
    apps: async () => apps,
    files: async text => files.filter(file => `${file.title} ${file.path}`.toLowerCase().includes(text.toLowerCase())),
    routines: async () => [],
    file: async () => {throw new Error('preview')},
    focus: async () => {},
    run: async () => {},
    startLive: async () => {},
    search: async (_query, _context, publish) => publish({bookmarks: [], history: [], chats: {accountId: 1, recent: [], found: []}}),
    querySignals: async text => {
      await new Promise(resolve => setTimeout(resolve, 10));
      const asking = text.split(/\s+/).length >= 2 || text.includes(' ');
      return {available: true, intentProbs: asking ? [0.02, 0.02, 0.82, 0.08, 0.03, 0.03] : [0.9, 0.02, 0.02, 0.02, 0.02, 0.02], vectorSq8: zeroVector, scale: 0};
    },
  }) as LauncherHost, []);
  return (
    <div className="mini-preview-frame">
      <Launcher
        host={host}
        setSize={() => {}}
        finish={async () => {}}
        compose={() => {}}
        ask={() => {}}
        resume={() => {}}
        hasDraft={false}
        query={query}
        setQuery={setQuery}
      />
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<Preview />);
