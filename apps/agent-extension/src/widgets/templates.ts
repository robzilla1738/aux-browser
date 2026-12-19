import type {WidgetSpec} from '../../../shared/widgets.ts';
import {t} from '../strings/t.ts';

const base = {size: 'medium', pins: {home: true, mini: false}, intervalMinutes: 0} as const;

// These keys are part of Settings links. Keep them stable as the gallery changes order.
export const widgetTemplates = new Map<string, WidgetSpec>([
  ['1', {...base, title: t('World clock'), kind: 'clock', appearance: {clock: 'analog'}, source: {kind: 'clock'}}],
  ['12', {
    ...base,
    title: t('Node.js stars'),
    kind: 'metric',
    source: {kind: 'json', url: 'https://api.github.com/repos/nodejs/node', path: 'stargazers_count'},
    intervalMinutes: 60,
  }],
  ['2', {...base, title: t('Site traffic'), kind: 'trend', appearance: {chart: 'bars'}, source: {kind: 'json'}, intervalMinutes: 5}],
  ['11', {
    ...base,
    title: t('Calendar'),
    kind: 'clock',
    source: {kind: 'clock'},
    appearance: {clock: 'calendar', hideTitle: true},
  }],
  ['0', {...base, title: t('Weather'), kind: 'weather', source: {kind: 'weather', city: 'Baton Rouge, LA', unit: 'f'}, intervalMinutes: 30}],
  ['3', {
    ...base,
    title: t('Up next'),
    kind: 'list',
    source: {kind: 'agent'},
  }],
  ['4', {...base, title: t('GitHub issues'), kind: 'list', source: {kind: 'github', url: 'repo:nodejs/node is:issue is:open'}, intervalMinutes: 15}],
  ['5', {
    ...base,
    title: t('Latest headlines'),
    kind: 'list',
    source: {kind: 'feed', url: 'https://withaux.com/changelog/rss.xml'},
    intervalMinutes: 30,
  }],
  ['6', {
    ...base,
    title: t('Morning briefing'),
    kind: 'text',
    size: 'wide',
    source: {kind: 'agent'},
  }],
  ['7', {...base, title: t('API value'), kind: 'metric', source: {kind: 'json', path: 'value'}, intervalMinutes: 15}],
  ['8', {
    ...base,
    title: t('Project progress'),
    kind: 'blocks',
    source: {kind: 'manual', data: {milestone: t('Launch'), percent: 72}},
    blocks: [
      {kind: 'value', path: 'milestone'},
      {kind: 'progress', path: 'percent', label: t('Complete')},
    ],
  }],
  ['13', {
    ...base,
    title: t('Focus time'),
    kind: 'trend',
    source: {kind: 'manual', data: {detail: t('Last 7 days'), series: [1, 2, 4, 2, 3, 2, 4]}},
    unit: t('h'),
  }],
  ['9', {...base, title: t('Quick note'), kind: 'text', source: {kind: 'manual', data: t('Write a note to keep it in view.')}}],
  ['14', {
    ...base,
    title: t('Scratchpad'),
    kind: 'custom',
    source: {kind: 'manual', data: t('Write a note to keep it in view.')},
    html: `<style>
  body { display: flex; flex-direction: column; height: 100dvh; gap: 10px }
  svg { width: 20px; height: 20px; color: var(--widget-accent) }
  textarea { flex: 1; min-height: 0; padding: 0; border: none; background: transparent;
    color: inherit; font: inherit; line-height: 1.5; resize: none; outline-offset: 2px; text-align: inherit }
  textarea::placeholder { color: inherit; opacity: .66 }
  @media (max-height: 62px) { svg { display: none } }
</style>
<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linejoin="round" stroke-linecap="round" stroke-width="1.75">
  <path d="M14 21H6a3 3 0 0 1-3-3V6a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v8l-7 7v-5a2 2 0 0 1 2-2h5M8 8h8M8 12h3"/>
</svg>
<textarea></textarea>
<script>
  const note = document.querySelector('textarea');
  note.placeholder = window.widgetData || '';
  note.setAttribute('aria-label', note.placeholder);
  const read = () => { note.value = localStorage.getItem('note') ?? '' };
  read();
  addEventListener('storage', read);
  note.oninput = () => localStorage.setItem('note', note.value);
</script>`,
  }],
  ['10', {
    ...base,
    title: t('Session counter'),
    kind: 'custom',
    source: {kind: 'manual', data: 0},
    html: `<style>
  body { display: flex; align-items: center; justify-content: center; gap: .8em; height: 100vh }
  button { border: none; border-radius: 50%; width: 2em; height: 2em; background: color-mix(in srgb, currentColor 14%, transparent); color: inherit; font: inherit; cursor: pointer }
  button:hover { background: color-mix(in srgb, currentColor 26%, transparent) }
  output { font-size: 2em; font-weight: 500; font-variant-numeric: tabular-nums }
</style>
<button>−</button><output></output><button>+</button>
<script>
  const count = document.querySelector('output');
  const read = () => { count.value = Number(localStorage.getItem('count') ?? window.widgetData) || 0 };
  read();
  addEventListener('storage', read);
  document.querySelectorAll('button').forEach((button, index) => {
    button.onclick = () => {
      count.value = Number(count.value) + (index ? 1 : -1);
      localStorage.setItem('count', count.value);
    };
  });
</script>`,
  }],
]);

// A routine can read connected services. A summary model only sees the
// published data, so never send a template task to it on the first save.
export function templateTask(key: string | null) {
  if (key === '3') return t('Publish my next meetings as a list of labels and times.');
  if (key === '6') return t('Check my calendar and tasks for today. Publish a short briefing with the three most important items.');
}
