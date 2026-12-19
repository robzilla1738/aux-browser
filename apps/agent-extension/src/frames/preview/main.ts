// The frames' preview: each in-page frame drawn in a box over a made-up host, with buttons that speak as the
// host does. For looking, not for shipping. `?frame=<name>&state=<n>` starts on one frame in one state.
import '../../tokens/tokens.css';
import '../frames.css';
import './preview.css';
import {make, type Fields, type Link} from '../frame.ts';
import {lassoPopup} from '../lasso.ts';
import {selectionHandle} from '../simple.ts';
import {translateStatus} from '../translate-status.ts';
import {applyPreviewDirection} from '../../strings/dir.ts';

applyPreviewDirection();

type Say = (type: string, fields?: Fields) => void;
type Frame = {name: string; mount(root: HTMLElement, link: Link): void; states: [label: string, run: (say: Say) => void][]};

const PICTURE = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="480" height="300"><rect width="480" height="300" fill="#7aa2c8"/><circle cx="360" cy="90" r="40" fill="#f5d76e"/><path d="M0 300 160 140 280 240 360 180 480 300z" fill="#3d6b4f"/></svg>')}`;
const TEXT = {text: 'Lisbon is the capital of Portugal.', selectionKind: 'text', canApply: true, sourceKind: 'document', requestKey: 'k1', focusPolicy: 'preserve-selection'};

/** A worker that answers a Lasso run slowly, in pieces. */
function port() {
  let listener: (message: {type: string; chunk?: string}) => void = () => {};
  const timers: ReturnType<typeof setTimeout>[] = [];
  return {
    postMessage(message: {type?: string}) {
      if (message.type !== 'lasso:transform:start') return timers.forEach(clearTimeout);
      'This is the preview answering. **Nothing** was sent anywhere.\n\n- One point\n- Another point'.split(' ').forEach((word, at, all) => timers.push(setTimeout(() => listener(at === all.length - 1 ? {type: 'lasso:transform:complete'} : {type: 'lasso:transform:chunk', chunk: `${word} `}), 90 * (at + 1))));
    },
    disconnect() {},
    onMessage: {addListener: (given: typeof listener) => void (listener = given)},
    onDisconnect: {addListener() {}},
  };
}

const FRAMES: Frame[] = [
  {name: 'selection-handle', mount: (root, link) => selectionHandle(root, link, {frameId: 'p', handlePlacement: 'bottom-right'}), states: [['at the end of a selection', say => say('SELECTION_HANDLE_SYNC', {handlePlacement: 'bottom-right', requestKey: 'k'})], ['at the start of a selection', say => say('SELECTION_HANDLE_SYNC', {handlePlacement: 'top-left', requestKey: 'k'})]]},
  {
    name: 'lasso',
    mount: (root, link) =>
      lassoPopup(root, link, {frameId: 'p', accountId: 4}, {connect: port as never, lastError: () => undefined, cachedSettings: async () => undefined, loadSettings: async () => undefined, copy: async () => {}, openTop() {}, renderAnswer: (element, markdown) => void import('../answer.tsx').then(({renderAnswer}) => renderAnswer(element, markdown))}),
    states: [
      ['a text selection', say => say('SELECTION_POPUP_SYNC', TEXT)],
      ['a region', say => say('SELECTION_POPUP_SYNC', {text: '', selectionKind: 'region', canApply: false, sourceKind: 'document', requestKey: 'k2', hasCode: true, previewImage: PICTURE, elementSummary: 'A paragraph'})],
      ['a finished exchange', say => (say('SELECTION_POPUP_SYNC', TEXT), say('SELECTION_POPUP_SHOW_RESULT', {displayContent: 'Translate', response: 'Lisboa é a capital de Portugal.'}))],
      ['Apply failed', say => (say('SELECTION_POPUP_SYNC', TEXT), say('SELECTION_POPUP_SHOW_RESULT', {displayContent: 'Shorten', response: 'Lisbon: capital of Portugal.'}), say('SELECTION_POPUP_APPLY_RESULT', {requestKey: TEXT.requestKey, success: false, error: 'This field cannot be changed.'}))],
    ],
  },
  {
    name: 'translate-status',
    mount: (root, link) => translateStatus(root, link, navigator.language),
    states: [
      ['translating', say => say('TRANSLATE_STATUS_SYNC', {status: 'translating', targetLanguage: 'en'})],
      ['translated from Japanese', say => say('TRANSLATE_STATUS_SYNC', {status: 'translated', targetLanguage: 'en', sourceLanguage: 'ja'})],
      ['an error', say => say('TRANSLATE_STATUS_SYNC', {status: 'error', targetLanguage: 'de', errorMessage: 'The page could not be translated.'})],
    ],
  },
];

const asked = new URLSearchParams(location.search);
const root = document.getElementById('root')!;
const set = (name: 'auxScheme' | 'auxStyle', value: string) => (value ? (document.documentElement.dataset[name] = value) : delete document.documentElement.dataset[name]);
const picker = (label: string, name: 'auxScheme' | 'auxStyle', options: [string, string][]) => {
  const select = make('select', '', {'aria-label': label}, ...options.map(([value, text]) => make('option', '', {value}, text)));
  select.addEventListener('change', () => set(name, select.value));
  return select;
};
const backdrop = make('select', '', {'aria-label': 'Page behind'}, make('option', '', {value: 'light'}, 'Over a light page'), make('option', '', {value: 'dark'}, 'Over a dark page'));
backdrop.addEventListener('change', () => (root.dataset.behind = backdrop.value));
root.dataset.behind = 'light';
root.append(make('header', 'preview__bar', {}, picker('Scheme', 'auxScheme', [['', 'System'], ['light', 'Light'], ['dark', 'Dark']]), picker('Style', 'auxStyle', [['', 'Standard'], ['glass', 'Glass'], ['standard-capsule', 'Standard + Capsule'], ['glass-capsule', 'Glass + Capsule']]), backdrop));

for (const frame of FRAMES.filter(each => !asked.get('frame') || each.name === asked.get('frame'))) {
  const stage = make('div', 'preview__frame');
  const log = make('code', 'preview__log');
  let handler: (message: {type: string} & Fields) => void = () => {};
  const link: Link = {
    send: (type, fields = {}) => {
      log.textContent = `${type} ${JSON.stringify(fields)}`.slice(0, 160);
      // The host answers what a real one would, so the frame can be used by hand.
      if (type === 'TRANSLATE_STATUS_PREPARE_LANGUAGE_MENU') handler({type: 'TRANSLATE_STATUS_SET_LANGUAGE_MENU_OPEN', menu: fields.menu});
      if (type === 'TRANSLATE_STATUS_CHANGE_LANGUAGES') handler({type: 'TRANSLATE_STATUS_SYNC', status: 'translated', ...fields});
      if (type === 'SELECTION_POPUP_APPLY') setTimeout(() => handler({type: 'SELECTION_POPUP_APPLY_RESULT', requestKey: fields.requestKey, success: true}), 400);
      if (type === 'SELECTION_POPUP_COPY_CODE') setTimeout(() => handler({type: 'SELECTION_POPUP_COPY_CODE_RESULT', success: true}), 120);
      if (type === 'SELECTION_POPUP_CODE_READ') setTimeout(() => handler({type: 'SELECTION_POPUP_CODE', id: fields.id, markup: '<p>Hello</p>', code: {kind: 'html', codexPrompt: 'Change this part of the page.'}}), 60);
    },
    onMessage: given => void (handler = given),
    reportSize: () => () => {},
  };
  const buttons = frame.states.map(([label, run], at) => {
    const button = make('button', '', {type: 'button'}, label);
    button.addEventListener('click', () => run((type, fields = {}) => handler({type, ...fields})));
    if (String(at) === (asked.get('state') ?? '0')) queueMicrotask(() => button.click());
    return button;
  });
  root.append(make('section', 'preview__section', {}, make('h2', '', {}, frame.name), make('div', 'preview__states', {}, ...buttons), stage, log));
  frame.mount(stage, link);
}
