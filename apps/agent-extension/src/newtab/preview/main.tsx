// The New Tab preview: the page's own HTML and scripts over a made-up browser and daemon. The address
// chooses the state; the bar at the top changes it by reloading, as a real new tab would load.
import '../../kit/kit.css';
import '../../chat/composer/view/composer.css';
import '../newtab.css';
import './preview.css';
import {READY_EVENT} from '../editor.ts';
import {mountNewTab} from '../mount.tsx';
import {BANNER_KEY, NUDGE_KEYS} from '../page-rules.ts';
import {startEditor} from '../start.ts';
import {standIn, type Preview} from './stand-in.ts';
import {applyPreviewDirection} from '../../strings/dir.ts';

applyPreviewDirection();
const query = new URLSearchParams(location.search);
const preview: Preview = {
  daemon: query.get('daemon') === 'starting' ? 'starting' : 'up',
  isIncognito: query.has('incognito'),
  isDefaultBrowser: query.has('default'),
  hasBanner: query.has('banner'),
  hasWelcome: query.has('welcome'),
  isUpdated: query.has('updated'), paused: query.has('paused'),
  provider: query.get('provider') ?? 'claude-code',
  answersInPasses: query.get('answers') === 'passes',
  isFolderMissing: query.get('folder') === 'missing',
  ...(query.get('member') ? {member: Number(query.get('member'))} : {}),
};
// Each load starts as a fresh profile would, apart from the theme and mode the theme script has already read.
for (const key of [BANNER_KEY, ...Object.values(NUDGE_KEYS)]) localStorage.removeItem(key);

const said = document.getElementById('preview-said')!;
const {chrome, loadDaemon} = standIn(preview, what => (said.textContent = `Preview: ${what}`));
// The page's own scripts read the browser from this name.
Object.assign(globalThis, {chrome});
if (preview.isIncognito) {
  document.documentElement.dataset.newTabIncognito = '';
  document.documentElement.dataset.auxScheme = 'dark';
  document.documentElement.className = 'dark';
}

const bar = document.getElementById('preview-bar') as HTMLFormElement;
for (const control of bar.querySelectorAll<HTMLSelectElement>('select')) {
  control.value = control.name === 'theme' ? (localStorage.getItem('theme') ?? '') : (query.get(control.name) ?? (query.has(control.value) ? control.value : ''));
  control.addEventListener('change', () => {
    const next = new URLSearchParams();
    for (const each of bar.querySelectorAll<HTMLSelectElement>('select')) {
      if (each.name === 'theme') each.value ? localStorage.setItem('theme', each.value) : localStorage.removeItem('theme');
      else if (each.name === 'flag') each.value && next.set(each.value, '');
      else if (each.value) next.set(each.name, each.value);
    }
    location.search = next.toString();
  });
}

// New chat's new chat runs over the app preview's made-up chats and daemon (app/stand-in.ts), as the app preview's does.
const place = () => import('../../app/stand-in.ts').then(async ({standInApp}) => {
  const {env} = await standInApp();
  return {env: {...env, navigate: (path: string) => void (said.textContent = `Preview: would go to ${path}`)}};
});
const editor = startEditor(chrome);
window.addEventListener(READY_EVENT, () => mountNewTab(chrome, editor, loadDaemon, place), {once: true});
