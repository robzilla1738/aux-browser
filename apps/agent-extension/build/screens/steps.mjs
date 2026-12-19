
export const LOOKS = {
  A: ['std-light', 'std-dark', 'glass-light', 'glass-dark', 'capsule-light', 'capsule-dark'],
  B: ['std-light', 'std-dark', 'capsule-dark'],
  C: ['std-light', 'std-dark'],
};

/** A look's document attributes: data-aux-scheme, and data-aux-style (absent for Standard). */
export function lookAttributes(look) {
  const [style, scheme] = look.split('-');
  return {auxScheme: scheme, ...(style === 'std' ? {} : {auxStyle: style})};
}

export const SIZES = {
  W: {width: 1440, height: 900},
  N: {width: 800, height: 700},
  P: {width: 1440, height: 900, panel: 400},
  'P-narrow': {width: 1440, height: 900, panel: 320},
};

const SETTINGS = [
  [/^general/, 'G2'], [/^appearance/, 'G3'], [/^shortcuts/, 'G4'], [/^mini-popup/, 'G5'], [/^agents/, 'G6'], [/^model/, 'G7'],
  [/^plugins\/skills/, 'G8'], [/^plugins\/mcps/, 'G9'], [/^memories/, 'G10'], [/^channels/, 'G11'], [/^(communication|inbox)/, 'G12'],
  [/^lasso/, 'G13'], [/^(experimental|developers|statistics)/, 'G14'], [/^privacy/, 'G15'], [/^account/, 'G16'],
  [/^(projects|archived-chats)/, 'G17'], [/^routines/, 'C11'],
];
const STEP_LOOKS = {S3: 'A', S4: 'C', S5: 'A', S6: 'C', S7: 'C', T1: 'A', T3: 'A', T4: 'A', C1: 'A', C2: 'B', C3: 'A', C4: 'A', C5: 'B', C7: 'A', C8: 'A', C9: 'B', C10: 'B', C11: 'B', G1: 'A', G3: 'A', U1: 'A', U2: 'C'};

/** The chat preview's composer states by the step they belong to; anything else is the composer itself (C1, or C4 on the page). */
const CHAT_STATES = [
  [/question|approval|confirmation/, {panel: 'C3', page: 'C3'}],
  [/run going|stopping|queue|queued|refused change|connection interrupted/, {panel: 'C2', page: 'C5'}],
  [/agent at work|agent in a Mac app/, {panel: 'C7', page: 'C8'}],
  [/cited answer|visual/, {panel: 'C4', page: 'C4'}],
];
const FRAMES = {'selection-handle': 'S4', lasso: 'S5', 'translate-status': 'S7'};

/**
 * One preview link as captures: {step, state, sizes, looks, subject}. `subject` is the element captured (null: the
 * whole viewport once the preview's own controls are hidden). Null for a link no screens-run step covers.
 */
export function stepOf(href, label) {
  const url = new URL(href, 'http://preview/');
  const page = url.pathname.slice(1), query = url.searchParams;
  // Where on the page, so two pages' "as usual" do not share a name.
  const where = query.get('page') ?? query.get('path') ?? query.get('hash') ?? query.get('frame') ?? '';
  const state = `${where} ${label}`;
  const of = (step, sizes, subject = null) => ({step, state, sizes, looks: LOOKS[STEP_LOOKS[step] ?? 'B'], subject});
  if (page === 'aux-settings-preview.html') {
    const step = SETTINGS.find(([pattern]) => pattern.test(query.get('page') ?? ''))?.[1] ?? 'G1';
    return of(step, ['W', 'N']);
  }
  if (page === 'aux-setup-preview.html') return of((query.get('path') ?? '').startsWith('/auth/') ? 'U2' : 'U1', ['W']);
  if (page === 'aux-newtab-preview.html') {
    const step = query.get('mode') === 'ask' || query.get('daemon') === 'starting' ? 'T3' : query.has('banner') || query.has('default') || query.get('provider') === 'other' || /nudge/.test(label) ? 'T4' : 'T1';
    return of(step, ['W', 'N']);
  }
  if (page === 'aux-chat-preview.html') {
    const frame = query.get('frame') ?? 'panel';
    if (frame === 'popup') return of('S3', ['W'], '.preview__popup');
    const found = CHAT_STATES.find(([pattern]) => pattern.test(label))?.[1];
    if (frame === 'panel') return of(found?.panel ?? 'C1', ['P', 'P-narrow'], '.preview__stage');
    return of(found?.page ?? 'C4', ['W', 'N']);
  }
  if (page === 'aux-app-preview.html') {
    const hash = query.get('hash') ?? '';
    return of(hash.includes('/projects') ? 'C10' : hash.endsWith('/tasks/') ? 'C9' : 'C8', ['W', 'N']);
  }
  if (page === 'aux-frames-preview.html') {
    const step = FRAMES[query.get('frame') ?? ''];
    return step ? of(step, ['W'], '.preview__frame') : null;
  }
  return null;
}

/** A capture's file name: `<step>-<look>-<size>-<state>.png`, the name the reference capture must have too. */
export const captureName = ({step, look, size, state}) =>
  `${step}-${look}-${size}-${state.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80)}.png`;

/** screens-run.md steps the preview cannot stand in for, and why: run them in the real browser. */
export const NEEDS_THE_BROWSER = {
  S1: 'the command bar (aux-tab-search.html) has no preview over stand-ins yet',
  S2: 'a system notification and its sound',
  S4: 'the handle beside a real selection on a web page, following scroll (the frame alone is captured here)',
  S5: 'the popup over a page, its growth and where focus stays (the frame alone is captured here)',
  S6: 'the dimmed backdrop and hole over a page, and the saved file name',
  S7: 'the page restored after Close (the pill is captured here)',
  S8: 'the zoom badge is drawn by the content script over a page',
  T1: 'first paint at 60 fps and nothing moving after it (the settled page is captured here)',
  T2: 'results from the browser’s own history, bookmarks and tabs',
  T5: 'a draft kept across closing and opening a tab',
  C6: 'scrolling a long chat during a run',
  C12: 'the Mac view over a real app',
  K1: 'menus, popovers and toasts opened by hand (their entrance, Escape, focus back)',
  K2: 'hover, pressed and focus states of the kit controls',
  K3: 'when the scroll bar shows',
  K4: 'keyboard order across a page',
  windows: 'Transparent and Frosted over the real window, Reduce Transparency and Reduce Motion as macOS sets them, the side panel’s drag to its narrowest',
  languages: 'every +L run: in the preview the catalog is English only',
};
