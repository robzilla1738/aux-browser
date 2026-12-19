import {ArrowUpRight, ChevronLeft, ChevronRight, List, Search} from 'lucide-react';
import {createPortal} from 'react-dom';
import {memo, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode} from 'react';
import {Failed, Group, Skeleton, Toasts} from '../kit/Kit.tsx';
import {PageItem, SectionMark, usePageItem} from './marks.tsx';
import {PAGE_TITLES} from '../pages/page-titles.ts';
import {currentSection, showsRail} from '../rail.ts';
import {currentItem, fillsPanel, isMemoryOpen, MENU, menuFor, type Capabilities, type MenuItem, type MenuSection} from '../routes.ts';
import {breadcrumb, search, searchKey, type Entry} from '../search.ts';
import type {Toaster} from '../toasts.ts';
import {t} from '../../strings/t.ts';
import {SUPPORT_AUX_URL} from '../../platform/service.ts';
import {useShownWhileScrolling} from '../../kit/use-shown-while-scrolling.ts';

export type ShellProps = {
  page: string;
  subpage?: string | undefined;
  capabilities: Capabilities;
  index?: readonly Entry[];
  /** Loads the search index on demand when `index` is not passed eagerly. */
  loadIndex?: () => Promise<readonly Entry[]>;
  isEmbedded?: boolean;
  toaster: Toaster;
  /** The field or section to bring into view once the page has drawn it (`?focusField=`, or a search result). */
  focus?: string | undefined;
  navigate(page: string, query?: Record<string, string>): void;
  open(address: string): void;
  children: ReactNode;
};

function MenuButton({item, isCurrent, isChild = false, onPress}: {item: MenuItem; isCurrent: boolean; isChild?: boolean; onPress(): void}) {
  const label = useRef<HTMLSpanElement>(null);
  return (
    <button
      type="button"
      className="kit-button kit-button--ghost settings-menu__item"
      data-child={isChild || undefined}
      data-support={item.id === 'support-aux' || undefined}
      aria-current={isCurrent ? 'page' : undefined}
      // The tooltip shows only when the label is cut off.
      onPointerEnter={event => (event.currentTarget.title = label.current && label.current.scrollWidth > label.current.clientWidth ? item.label : '')}
      onClick={onPress}
    >
      <SectionMark id={item.id} isCurrent={isCurrent} />
      <span ref={label} className="settings-menu__label">
        {item.label}
      </span>
      {item.href ? <ArrowUpRight className="settings-menu__out" size={14} strokeWidth={1.75} aria-hidden /> : null}
    </button>
  );
}

function MenuFolder({item, page, current, onPress}: {item: MenuItem; page: string; current: string | undefined; onPress(item: MenuItem): void}) {
  const list = useId();
  const [override, setOverride] = useState<{page: string; expanded: boolean}>();
  const containsPage = isMemoryOpen(page);
  const expanded = override?.page === page ? override.expanded : containsPage;
  return (
    <div className="settings-menu__folder">
      <button type="button" className="kit-button kit-button--ghost settings-menu__item" aria-expanded={expanded} aria-controls={list} data-contains-page={containsPage || undefined} onClick={() => setOverride({page, expanded: !expanded})}>
        <SectionMark id={item.id} isOpen={expanded} isCurrent={containsPage && !expanded} />
        <span className="settings-menu__label">{item.label}</span>
        <ChevronRight className="settings-menu__chevron" size={14} strokeWidth={1.75} aria-hidden />
      </button>
      <div id={list} className="settings-menu__children" data-open={expanded} inert={!expanded}>
        <div>
          {item.children?.map(child => <MenuButton key={child.id} item={child} isChild isCurrent={current === child.id} onPress={() => onPress(child)} />)}
        </div>
      </div>
    </div>
  );
}

function MenuGroup({section, page, current, press}: {section: MenuSection; page: string; current: string | undefined; press(item: MenuItem): void}) {
  const group = useId();
  const items = useRef<HTMLDivElement>(null);
  const [collapsed, setCollapsed] = useState(false);
  const containsPage = section.items.some(item => item.id === current || item.children?.some(child => child.id === current));
  // A deep link or search hit must always reveal its destination.
  useLayoutEffect(() => {
    if (containsPage) setCollapsed(false);
  }, [containsPage, page]);
  useLayoutEffect(() => {
    if (containsPage && !collapsed) items.current?.querySelector<HTMLElement>('[aria-current="page"]')?.scrollIntoView?.({block: 'nearest'});
  }, [containsPage, page, collapsed]);
  return (
    <div className="settings-menu__section">
      {section.heading ? (
        <h2 className="settings-menu__heading">
          <button type="button" aria-controls={group} aria-expanded={!collapsed} data-current={containsPage && collapsed || undefined}
            onClick={() => setCollapsed(value => !value)}>
            {section.heading}
            <ChevronRight className="settings-menu__chevron" size={12} strokeWidth={1.75} aria-hidden />
          </button>
        </h2>
      ) : null}
      <div ref={items} id={group} className="settings-menu__items" hidden={collapsed}>
        {section.items.map(item => item.children
          ? <MenuFolder key={item.id} item={item} page={page} current={current} onPress={press} />
          : <MenuButton key={item.id} item={item} isCurrent={current === item.id} onPress={() => press(item)} />)}
      </div>
    </div>
  );
}

const Menu = memo(function Menu({page, capabilities, navigate, open}: Pick<ShellProps, 'page' | 'capabilities' | 'navigate' | 'open'>) {
  const current = currentItem(page);
  const press = (item: MenuItem) => (item.page ? navigate(item.page) : open(item.href!));
  return (
    <nav className="settings-menu" aria-label={t('Settings sections')} onKeyDown={event => {
      if (event.altKey || event.metaKey || event.ctrlKey || !['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
      const buttons = [...event.currentTarget.querySelectorAll('button')].filter(button => !button.closest('[hidden], [inert]'));
      const from = buttons.indexOf(event.target as HTMLButtonElement);
      if (from === -1) return;
      event.preventDefault();
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : from + (event.key === 'ArrowDown' ? 1 : -1);
      buttons[next]?.focus();
    }}>
      {menuFor(capabilities).map((section, index) => (
        <MenuGroup key={section.heading ?? index} section={section} page={page} current={current} press={press} />
      ))}
    </nav>
  );
});

const EMPTY_INDEX: readonly Entry[] = [];

/** Whether an element takes typed text (or records a shortcut), where Settings search shortcuts must not hijack keys. */
function isEditableTarget(element: Element | null): boolean {
  if (!(element instanceof HTMLElement)) return false;
  if (element.isContentEditable || element.closest('[data-recording="true"]')) return true;
  const tag = element.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const type = (element as HTMLInputElement).type;
    return type !== 'checkbox' && type !== 'radio' && type !== 'button' && type !== 'submit' && type !== 'reset' && type !== 'range';
  }
  return element.getAttribute('role') === 'textbox' || element.getAttribute('role') === 'combobox';
}

/** Settings search. Its text and on-demand index are its own state: typing draws this field and its results, and nothing else. */
function SearchField({index, loadIndex, onOpen}: {index?: readonly Entry[]; loadIndex?: () => Promise<readonly Entry[]>; onOpen(entry: Entry): void}) {
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);
  const [isFocused, setFocused] = useState(false);
  const [wantsIndex, setWantsIndex] = useState(false);
  const [loadedIndex, setLoadedIndex] = useState<readonly Entry[]>();
  const field = useRef<HTMLInputElement>(null);
  const list = useId();
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented) return;
      if (document.querySelector('dialog[open], [data-recording="true"]')) return;
      const active = document.activeElement;
      const isFind = (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f';
      const isSlash = !event.metaKey && !event.ctrlKey && !event.altKey && event.key === '/';
      if (!isFind && !isSlash) return;
      // If search is already focused (or focus is inside any text input / shortcut recorder), let ⌘F reach browser find and `/` type normally.
      if (active === field.current || isEditableTarget(active)) return;
      event.preventDefault();
      setWantsIndex(true);
      field.current?.focus();
      field.current?.select();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
  useEffect(() => {
    if (index || !loadIndex || !wantsIndex) return;
    let isCurrent = true;
    void loadIndex().then(entries => {
      if (isCurrent) setLoadedIndex(entries);
    }, () => { if (isCurrent) setLoadedIndex(EMPTY_INDEX); });
    return () => { isCurrent = false; };
  }, [index, loadIndex, wantsIndex]);
  const activeIndex = index ?? loadedIndex ?? EMPTY_INDEX;
  const isLoading = !index && Boolean(loadIndex) && wantsIndex && loadedIndex === undefined;
  const results = search(activeIndex, query);
  const isOpen = isFocused && query.trim() !== '';
  const chosen = Math.min(selected, Math.max(results.length - 1, 0));
  const open = (entry: Entry) => (setQuery(''), onOpen(entry));
  // In braces: Chromium's scrollIntoView returns a promise, which React would take for the effect's cleanup.
  useEffect(() => {
    if (isOpen) document.getElementById(`${list}-${chosen}`)?.scrollIntoView({block: 'nearest'});
  }, [isOpen, chosen]);
  return (
    <div className="settings-search">
      <Search className="settings-search__icon" size={16} strokeWidth={1.75} aria-hidden />
      <input
        ref={field}
        className="settings-search__field"
        role="combobox"
        aria-label={t('Search settings')}
        aria-expanded={isOpen}
        aria-controls={list}
        aria-activedescendant={isOpen && results.length ? `${list}-${chosen}` : undefined}
        placeholder={t('Search…')}
        value={query}
        onChange={event => (setWantsIndex(true), setQuery(event.target.value), setSelected(0))}
        onFocus={() => (setWantsIndex(true), setFocused(true))}
        onBlur={() => setFocused(false)}
        onKeyDown={event => {
          const move = searchKey({key: event.key, isComposing: event.nativeEvent.isComposing}, {query, count: results.length, selected: chosen});
          if (!move) return;
          event.preventDefault();
          if (move.kind === 'select') setSelected(move.index);
          else if (move.kind === 'open') open(results[chosen]!);
          else if (move.kind === 'clear') setQuery('');
          else event.currentTarget.blur();
        }}
      />
      {isOpen ? (
        // Pressing on the panel does not take focus from the field.
        <div className="settings-search__results" onPointerDown={event => event.preventDefault()}>
          <div id={list} role="listbox" aria-busy={isLoading || undefined} aria-label={t('Settings search results')} className="settings-search__list">
            {results.map((entry, at) => (
              <button key={`${entry.page}/${entry.title}/${entry.kind === 'field' ? entry.section : ''}`} id={`${list}-${at}`} type="button" role="option" aria-selected={at === chosen} className="kit-button kit-button--ghost settings-search__result" onPointerMove={() => setSelected(at)} onFocus={() => setSelected(at)} onClick={() => open(entry)}>
                <span className="settings-search__title">{entry.title}</span>
                <span className="settings-search__page">{breadcrumb(entry)}</span>
              </button>
            ))}
            {isLoading ? [58, 74, 46].map(width => (
              <div key={width} className="settings-search__result" aria-hidden>
                <Skeleton width={width + '%'} height={12} />
                <Skeleton width="34%" height={9} />
              </div>
            )) : results.length ? null : <p className="settings-search__none">{t('No settings found')}</p>}
          </div>
        </div>
      ) : null}
    </div>
  );
}

const scrollBehavior = (): ScrollBehavior => (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth');

export const FOCUS_WAIT_MS = 2_000;

/** What the person does to take the page over from a row search brought into view. */
const TAKEN_OVER = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;

/** Keeps a row search brought into view in the middle while the page is still drawing: its sections arrive and its reads
 * land after the row is first drawn, and a scroll aimed before then stops short of it. Each time the row moves within the
 * page it is centred again, until the person scrolls or presses in the page, or FOCUS_WAIT_MS has passed. */
function holdInView(area: HTMLElement, target: HTMLElement, center: () => void): () => void {
  const placeOf = () => target.getBoundingClientRect().top - area.getBoundingClientRect().top + area.scrollTop;
  let place = placeOf();
  const sizes = new ResizeObserver(() => {
    if (!target.isConnected || placeOf() === place) return;
    place = placeOf();
    center();
  });
  for (const child of area.children) sizes.observe(child);
  const timer = setTimeout(() => release(), FOCUS_WAIT_MS);
  const release = () => {
    sizes.disconnect();
    clearTimeout(timer);
    for (const type of TAKEN_OVER) area.removeEventListener(type, release);
  };
  for (const type of TAKEN_OVER) area.addEventListener(type, release, {passive: true});
  return release;
}

/** Brings the field (or a section, by its title) into view once the selected page has drawn it, waiting up to 2 s, and
 * holds it there while the page settles; then, for a field the page has not drawn (a row shown only in some states), its
 * section's heading. */
function useFocusOn(column: {current: HTMLElement | null}, focus: string | undefined, section: string | undefined, page: string, request = 0) {
  useEffect(() => {
    const area = column.current;
    if (!focus || !area) return;
    let release = () => {};
    const marked = (attribute: string, title: string, scope = area) => [...scope.querySelectorAll<HTMLElement>(`[${attribute}]`)].find(element => element.getAttribute(attribute) === title);
    const heading = (title: string) => (marked('data-settings-section', title) ?? marked('data-settings-id', title))?.querySelector<HTMLElement>('h2');
    const findTarget = (name: string) => {
      const byId = marked('data-settings-id', name);
      const group = section ? marked('data-settings-section', section) : undefined;
      return marked('data-settings-field', name, group) ?? heading(name) ?? (byId && !byId.hasAttribute('data-settings-section') ? byId : undefined);
    };
    const translated = t(focus);
    const bring = (target: HTMLElement) => {
      for (let around = target.closest('details'); around; around = around.parentElement?.closest('details') ?? null) around.open = true;
      const center = () => target.scrollIntoView({block: 'center', behavior: scrollBehavior()});
      center();
      target.classList.remove('settings-flash');
      void target.offsetWidth;
      target.classList.add('settings-flash');
      release = holdInView(area, target, center);
    };
    const attempt = () => {
      const target = findTarget(focus) ?? (translated !== focus ? findTarget(translated) : undefined);
      if (target) bring(target);
      return target !== undefined;
    };
    if (attempt()) return () => release();
    const observer = new MutationObserver(() => void (attempt() && stop()));
    const timer = setTimeout(() => {
      stop();
      const fallback = section === undefined ? undefined : heading(section);
      if (fallback) bring(fallback);
    }, FOCUS_WAIT_MS);
    const stop = () => {
      observer.disconnect();
      clearTimeout(timer);
    };
    observer.observe(area, {childList: true, subtree: true});
    return () => (stop(), release());
  }, [column, focus, section, page, request]);
}

/** The page's sections, named, in the panel's right margin: the one in view lit, each a way to it. */
function Rail({scroller, page}: {scroller: {current: HTMLElement | null}; page: string}) {
  const [titles, setTitles] = useState<string[]>([]);
  const [heading, setHeading] = useState<HTMLElement | null>(null);
  const [current, setCurrent] = useState(0);
  const [width, setWidth] = useState(0);
  const held = useRef<number | undefined>(undefined);
  useEffect(() => {
    const area = scroller.current;
    if (!area) return;
    const headings = () => [...area.querySelectorAll<HTMLElement>('[data-settings-section]')];
    const follow = () => {
      const top = area.getBoundingClientRect().top;
      setCurrent(currentSection(headings().map(section => section.getBoundingClientRect().top - top), area.scrollTop + area.clientHeight >= area.scrollHeight - 1, held.current));
    };
    const read = () => {
      const next = headings().map(section => section.dataset.settingsSection!);
      setTitles(before => (before.join('\n') === next.join('\n') ? before : next));
      setWidth(area.clientWidth);
      setHeading(area.querySelector<HTMLElement>('.settings-title'));
      follow();
    };
    const release = () => {
      held.current = undefined;
      follow();
    };
    // Sections added or removed while the page is open are picked up.
    const sections = new MutationObserver(read);
    sections.observe(area, {childList: true, subtree: true});
    const size = new ResizeObserver(read);
    size.observe(area);
    area.addEventListener('scroll', follow, {passive: true});
    area.addEventListener('scrollend', release);
    read();
    return () => {
      sections.disconnect();
      size.disconnect();
      area.removeEventListener('scroll', follow);
      area.removeEventListener('scrollend', release);
    };
  }, [scroller, page]);
  const jump = (index: number) => {
    const section = scroller.current?.querySelectorAll<HTMLElement>('[data-settings-section]')[index];
    if (!section) return;
    held.current = index;
    setCurrent(index);
    const target = section.querySelector<HTMLElement>('h2') ?? section;
    target.tabIndex = -1;
    target.focus({preventScroll: true});
    section.scrollIntoView({block: 'start', behavior: scrollBehavior()});
  };
  if (!showsRail(titles.length, width)) {
    // A native picker also works in a split or the embedded sidebar, where
    // the full list of headings would cover settings controls.
    if (!heading || titles.length < 3 || !width) return null;
    const label = t('Settings sections on this page');
    return createPortal(
      <label className="settings-jump" title={label}>
        <List size={16} strokeWidth={1.75} aria-hidden />
        <select aria-label={label} value="" onChange={event => jump(Number(event.currentTarget.value))}>
          <option value="" disabled hidden>{label}</option>
          {titles.map((title, index) => <option key={index} value={index}>{title}</option>)}
        </select>
      </label>,
      heading,
    );
  }
  return (
    <nav className="settings-rail" aria-label={t('Settings sections on this page')}>
      {titles.map((title, index) => {
        const revealIfCut = (button: HTMLButtonElement) => {
          const label = button.querySelector<HTMLElement>('.settings-rail__label');
          button.title = label && label.scrollWidth > label.clientWidth ? title : '';
        };
        return (
        <button
          key={title}
          type="button"
          className="settings-rail__mark"
          aria-current={index === current ? 'true' : undefined}
          onPointerEnter={event => revealIfCut(event.currentTarget)}
          onFocus={event => revealIfCut(event.currentTarget)}
          onClick={() => jump(index)}
        >
          <span className="settings-rail__bar" />
          <span className="settings-rail__label">{title}</span>
        </button>
        );
      })}
    </nav>
  );
}

/** Below this width the menu and the page take turns: the page shows with a way back to the menu. */
const NARROW = '(width < 640px)';
const isNarrowNow = () => window.matchMedia(NARROW).matches;
const subscribeNarrow = (listener: () => void) => {
  const query = window.matchMedia(NARROW);
  query.addEventListener('change', listener);
  return () => query.removeEventListener('change', listener);
};

export function Shell({page, subpage, capabilities, index, loadIndex, isEmbedded = false, toaster, focus, navigate, open, children}: ShellProps) {
  const scroller = useRef<HTMLDivElement>(null);
  const isNarrow = useSyncExternalStore(subscribeNarrow, isNarrowNow) && !isEmbedded;
  const [isMenuShown, setMenuShown] = useState(false);
  const shell = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const isFirstView = useRef(true);
  const byKeyboard = useRef(false);
  // Narrow, the menu and the page take turns, and keyboard focus goes with the view: to the way back from the menu, to the
  // current item in it from the page.
  useEffect(() => {
    if (isFirstView.current) return void (isFirstView.current = false);
    if (!isNarrow) return;
    const current = shell.current?.querySelector<HTMLElement>('.settings-menu [aria-current]');
    const visible = current?.closest('[hidden], [inert]') ? shell.current?.querySelector<HTMLElement>('.settings-menu__heading [data-current], .settings-menu__folder [data-contains-page]') : current;
    if (isMenuShown) visible?.scrollIntoView?.({block: 'nearest'});
    if (!byKeyboard.current) return;
    byKeyboard.current = false;
    (isMenuShown ? visible ?? shell.current?.querySelector<HTMLElement>('.settings-search__field') : back.current)?.focus();
  }, [isMenuShown]);
  const go = useCallback((to: string, query?: Record<string, string>) => {
    const active = document.activeElement;
    byKeyboard.current = Boolean(active?.closest('.settings__menu')) && !active?.matches(':active');
    setMenuShown(false);
    navigate(to, query);
  }, [navigate]);
  const [searchFocus, setSearchFocus] = useState<{title: string; page: string; section: string | undefined; at: number}>();
  const [focusIndex, setFocusIndex] = useState<readonly Entry[]>();
  // Changing page scrolls the page column to the top.
  useLayoutEffect(() => void scroller.current?.scrollTo({top: 0}), [page, subpage]);
  useShownWhileScrolling(scroller);
  // A search result names its own section; `?focusField=` names only the title, so its section is the page's field of that title.
  const fromSearch = searchFocus?.page === page ? searchFocus : undefined;
  const needsFocusIndex = !index && Boolean(loadIndex) && Boolean(focus) && !fromSearch;
  useEffect(() => {
    if (!needsFocusIndex || !loadIndex) return;
    let isCurrent = true;
    void loadIndex().then(entries => {
      if (isCurrent) setFocusIndex(entries);
    }, () => {});
    return () => { isCurrent = false; };
  }, [needsFocusIndex, loadIndex]);
  const focusEntries = index ?? focusIndex ?? EMPTY_INDEX;
  const focusTitle = fromSearch ? fromSearch.title : focus;
  const focusLookup = focusTitle ? t(focusTitle) : undefined;
  const focusSection = fromSearch ? fromSearch.section
    : focusEntries.find((entry): entry is Extract<Entry, {kind: 'field'}> => entry.kind === 'field' && entry.page === page && (entry.title === focusTitle || entry.title === focusLookup))?.section;
  useFocusOn(scroller, focusTitle, focusSection, page, searchFocus?.at ?? 0);
  const choosePage = useCallback((to: string) => {
    setSearchFocus(undefined);
    if (to === page) scroller.current?.scrollTo({top: 0});
    go(to);
  }, [go, page]);
  const openResult = (entry: Entry) => {
    if (entry.kind === 'page') return entry.href ? open(entry.href) : choosePage(entry.page);
    setSearchFocus({title: entry.title, page: entry.page, section: entry.kind === 'field' ? entry.section : undefined, at: (searchFocus?.at ?? 0) + 1});
    go(entry.page);
  };
  const isFull = fillsPanel(page);
  return (
    <div ref={shell} className="settings" data-embedded={isEmbedded || undefined} data-view={isNarrow ? (isMenuShown ? 'menu' : 'page') : undefined}>
      {isEmbedded ? null : (
        <aside className="settings__menu">
          <SearchField index={index} loadIndex={loadIndex} onOpen={openResult} />
          <Menu page={page} capabilities={capabilities} navigate={choosePage} open={open} />
          <footer className="settings__support">
            <MenuButton item={{id: 'support-aux', label: t('Support Aux'), href: SUPPORT_AUX_URL}} isCurrent={false} onPress={() => open(SUPPORT_AUX_URL)} />
          </footer>
        </aside>
      )}
      <main className="settings__content">
        {isNarrow ? (
          <header className="settings__back">
            <button ref={back} type="button" className="kit-button kit-button--ghost kit-button--sm settings__back-button" aria-label={t('Back')} onClick={event => (byKeyboard.current = event.detail === 0, setMenuShown(true))}>
              <ChevronLeft size={16} strokeWidth={1.75} aria-hidden />
              <span>{t('Settings')}</span>
            </button>
          </header>
        ) : null}
        <div className="settings__panel">
          {isFull ? (
            <div className="settings__full">{children}</div>
          ) : (
            <>
              <div ref={scroller} className="settings__scroll">
                <div className="settings__column" data-wide={page.startsWith('plugins/') || undefined} data-page={page === 'inbox' || page === 'archived-chats' ? page : undefined}>
                  <PageItem value={currentItem(page)}>{children}</PageItem>
                </div>
              </div>
              <Rail key={page} scroller={scroller} page={page} />
            </>
          )}
        </div>
      </main>
      <Toasts toaster={toaster} />
    </div>
  );
}

/** What stands in a page's place when its first read of the daemon failed (env.ts `useLoaded`): one state for every
 * page, saying what the person can do, with Retry. */
export function PageFailed({failure, onRetry}: {failure: string; onRetry(): void}) {
  return (
    <Group>
      <Failed title={t('Couldn’t load this page')} description={failure} onRetry={onRetry} />
    </Group>
  );
}

/** What stands in a page's place while its code or first data loads (section 2): the page's own head (its mark and title,
 * which the menu already knows) and the kit's own section, card and rows with bars where their words and controls come, so
 * the page draws over the same lines instead of moving them. */
export function PagePlaceholder({page}: {page?: string} = {}) {
  const item = usePageItem();
  const hasBack = page === 'communication' || page === 'live-folders';
  const title = (page && PAGE_TITLES[page]) ?? MENU.flatMap(section => section.items.flatMap(each => [each, ...(each.children ?? [])])).find(each => each.id === item)?.label;
  return (
    <div className="settings-placeholder" aria-busy aria-label={t('Loading')}>
      <header className="settings-title">
        {item ? <SectionMark id={item} size="page" /> : <Skeleton width={44} height={44} radius="var(--aux-radius-lg)" />}
        {title ? <h1>{title}</h1> : <Skeleton width={180} height={28} />}
        {hasBack && <p><Skeleton width={124} height={20} /></p>}
      </header>
      <div className="settings-body">
        <section className="settings-section">
          <Skeleton width={96} height={13} />
          <div className="settings-groups">
            <div className="settings-group">
              {[[38, 62], [30, 48], [44, 56], [34, 40]].map(([name, line], row) => (
                <div key={row} className="settings-row">
                  <div className="settings-row__label settings-row__label--skeleton">
                    <Skeleton width={`${name}%`} height={14} />
                    <Skeleton width={`${line}%`} height={10} />
                  </div>
                  <div className="settings-row__control">
                    <Skeleton width={row % 2 ? 44 : 96} height={row % 2 ? 24 : 32} radius={row % 2 ? '999px' : 'var(--aux-radius-lg)'} />
                  </div>
                </div>
              ))}
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
