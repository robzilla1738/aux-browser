import {icon, ICONS, make, type Link} from './frame.ts';
import {text} from './strings.ts';
import {codeOf} from '../content/translate-plan.ts';

/** The thirty-nine languages, each by its own name in its own script. */
export const LANGUAGES: readonly {code: string; displayName: string}[] = [
  ['ar', 'العربية'], ['bg', 'Български'], ['bn', 'বাংলা'], ['cs', 'Čeština'], ['da', 'Dansk'], ['de', 'Deutsch'], ['el', 'Ελληνικά'], ['en', 'English'], ['es', 'Español'], ['fi', 'Suomi'],
  ['fr', 'Français'], ['he', 'עברית'], ['hi', 'हिन्दी'], ['hr', 'Hrvatski'], ['hu', 'Magyar'], ['id', 'Bahasa Indonesia'], ['it', 'Italiano'], ['ja', '日本語'], ['kn', 'ಕನ್ನಡ'], ['ko', '한국어'],
  ['lt', 'Lietuvių'], ['mr', 'मराठी'], ['nl', 'Nederlands'], ['no', 'Norsk'], ['pl', 'Polski'], ['pt', 'Português'], ['ro', 'Română'], ['ru', 'Русский'], ['sk', 'Slovenčina'], ['sl', 'Slovenščina'],
  ['sv', 'Svenska'], ['ta', 'தமிழ்'], ['te', 'తెలుగు'], ['th', 'ไทย'], ['tr', 'Türkçe'], ['uk', 'Українська'], ['vi', 'Tiếng Việt'], ['zh', '中文'], ['zh-Hant', '繁體中文'],
].map(([code, displayName]) => ({code: code!, displayName: displayName!}));

const TRADITIONAL = ['zh-hant', 'zh-tw', 'zh-hk', 'zh-mo'];
const ALIASES: Record<string, string> = {iw: 'he', in: 'id', nb: 'no', nn: 'no'};
/** The language a locale means; an unknown one is English. */
export function languageOf(locale: string): string {
  const tag = locale.toLowerCase().replaceAll('_', '-');
  if (TRADITIONAL.some(prefix => tag === prefix || tag.startsWith(`${prefix}-`))) return 'zh-Hant';
  const first = tag.split('-')[0] ?? '';
  const code = ALIASES[first] ?? first;
  return LANGUAGES.some(language => language.code === code) ? code : 'en';
}
/** A language as the host takes it: {code, displayName}. */
const languageNamed = (code: string) => LANGUAGES.find(language => language.code === code) ?? {code, displayName: code};
const nameOf = (code: string | undefined): string => LANGUAGES.find(language => language.code === code)?.displayName ?? text('auto');

export type Pair = {targetLanguage: string; sourceLanguage?: string};
/** A menu's items in order, with the other side's language disabled. */
export function menuItems(menu: 'source' | 'target', pair: Pair): {code: string | undefined; name: string; isChosen: boolean; isDisabled: boolean}[] {
  const [chosen, other] = menu === 'source' ? [pair.sourceLanguage, pair.targetLanguage] : [pair.targetLanguage, pair.sourceLanguage];
  const first = LANGUAGES.filter(language => language.code === chosen);
  const rest = LANGUAGES.filter(language => language.code !== chosen);
  return [...(menu === 'source' ? [{code: undefined, name: text('auto'), isChosen: chosen === undefined, isDisabled: false}] : []), ...[...first, ...rest].map(language => ({code: language.code, name: language.displayName, isChosen: language.code === chosen, isDisabled: language.code === other}))];
}

export function translateStatus(root: HTMLElement, link: Link, uiLanguage: string) {
  // Before the first sync: translating into the browser's own language.
  let state: Pair & {status: string} = {status: 'translating', targetLanguage: languageOf(uiLanguage)};
  let open: 'source' | 'target' | undefined;
  const source = make('button', 'frame-select', {type: 'button', 'aria-label': text('sourceLanguage'), 'aria-haspopup': 'listbox'});
  const target = make('button', 'frame-select', {type: 'button', 'aria-label': text('translationLanguage'), 'aria-haspopup': 'listbox'});
  const close = make('button', 'frame-button frame-button--icon', {type: 'button', 'aria-label': text('closeTranslationStatus')}, icon(ICONS.circleX, 16));
  const list = make('div', 'frame-menu', {role: 'listbox', hidden: ''});
  const pill = make('div', 'frame-glass frame-translate frame-enter', {}, make('span', 'frame-translate__glyph', {}, icon(ICONS.translate, 20)), make('span', 'frame-translate__pair', {}, source, icon(ICONS.arrow, 16), target), close);
  const measure = make('div', 'frame-pad frame-pad--8', {}, pill, list);
  root.append(measure);

  function draw() {
    source.replaceChildren(nameOf(state.sourceLanguage), icon(ICONS.chevron, 16));
    target.replaceChildren(...(state.status === 'translating' ? [make('span', 'frame-spinner', {'aria-hidden': 'true'})] : []), nameOf(state.targetLanguage), icon(ICONS.chevron, 16));
    source.setAttribute('aria-expanded', String(open === 'source'));
    target.setAttribute('aria-expanded', String(open === 'target'));
    // While a menu is open the content is kept 288 high, in the room the host made.
    measure.toggleAttribute('data-menu-open', open !== undefined);
    list.hidden = open === undefined;
    if (!open) return;
    const menu = open;
    list.setAttribute('aria-label', menu === 'source' ? text('sourceLanguage') : text('translationLanguage'));
    list.dataset.menu = menu;
    list.replaceChildren(
      ...menuItems(menu, state).map(item => {
        const option = make('button', 'frame-menu__item', {type: 'button', role: 'option', 'aria-selected': String(item.isChosen)}, item.name);
        option.disabled = item.isDisabled;
        option.addEventListener('click', () => {
          const pair: Pair = menu === 'source' ? {targetLanguage: state.targetLanguage, ...(item.code ? {sourceLanguage: item.code} : {})} : {targetLanguage: item.code!, ...(state.sourceLanguage ? {sourceLanguage: state.sourceLanguage} : {})};
          closeMenu();
          link.send('TRANSLATE_STATUS_CHANGE_LANGUAGES', {targetLanguage: languageNamed(pair.targetLanguage), ...(pair.sourceLanguage ? {sourceLanguage: languageNamed(pair.sourceLanguage)} : {})});
        });
        return option;
      }),
    );
  }
  function closeMenu() {
    if (!open) return;
    open = undefined;
    draw();
    link.send('TRANSLATE_STATUS_LANGUAGE_MENU_CLOSED');
  }
  // A menu needs more room than the pill's frame has: the host is asked first, and the menu opens on its reply.
  const ask = (menu: 'source' | 'target') => (open === menu ? closeMenu() : link.send('TRANSLATE_STATUS_PREPARE_LANGUAGE_MENU', {menu}));
  source.addEventListener('click', () => ask('source'));
  target.addEventListener('click', () => ask('target'));
  close.addEventListener('click', () => link.send('TRANSLATE_STATUS_CLOSE'));
  window.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    if (open) closeMenu();
    else link.send('TRANSLATE_STATUS_CLOSE');
  });
  link.onMessage(message => {
    const targetCode = codeOf(message.targetLanguage);
    if (message.type === 'TRANSLATE_STATUS_SYNC' && targetCode) {
      const sourceCode = codeOf(message.sourceLanguage);
      state = {status: String(message.status), targetLanguage: targetCode, ...(sourceCode ? {sourceLanguage: sourceCode} : {})};
      pill.title = typeof message.errorMessage === 'string' ? message.errorMessage : '';
      draw();
    } else if (message.type === 'TRANSLATE_STATUS_SET_LANGUAGE_MENU_OPEN') {
      const next = message.menu === 'source' || message.menu === 'target' ? message.menu : undefined;
      if (next === undefined) return closeMenu();
      open = next;
      draw();
      list.querySelector<HTMLElement>('[aria-selected="true"]')?.focus();
    }
  });
  draw();
  link.reportSize(measure, 'TRANSLATE_STATUS_READY');
}
