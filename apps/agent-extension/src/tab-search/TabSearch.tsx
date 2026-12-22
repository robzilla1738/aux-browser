import {AppWindow, ArrowUpRight, Blocks, Bookmark, Brain, CircleDot, Command, CornerDownLeft, CornerDownRight, Ellipsis, FolderClosed, Ghost, History, MessageCircle, MessageSquare, Plus, Puzzle, Search, SquareMousePointer, TextQuote, Zap, type LucideIcon} from 'lucide-react';
import {lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode} from 'react';
import type {Bar} from './bar.ts';
import type {Item} from './items.ts';
import {fieldKeyIntent, isCloseShortcut} from './keyboard.ts';
import {isAway} from './away.ts';
import {MARK_PATHS, MARK_VIEW_BOX} from '../content/mark.ts';
import type {Scope} from './scopes.ts';
import {chordKeys, drawnKeys, spokenKeys, type Key} from '../kit/shortcut.ts';

// Only Other Tools displays provider logos. Load their artwork alongside the session lookup.
const loadToolMarks = () => import('../continue/ToolMark.tsx');
const ToolMark = lazy(async () => ({default: (await loadToolMarks()).ToolMark}));

const ICON = {size: 18, strokeWidth: 1.75, 'aria-hidden': true} as const;
const FALLBACK_ICONS: Partial<Record<Item['kind'], LucideIcon>> = {'open-tab': SquareMousePointer, 'aux-logical-tab': SquareMousePointer, history: History, bookmark: Bookmark, extension: Puzzle};
const SCOPE_ICONS: Record<Scope, LucideIcon> = {tabs: AppWindow, history: History, bookmarks: Bookmark, chats: MessageCircle, actions: Command, sessions: Blocks};
/** Option-Shift-Return, which opens the selected row in a Ghost (section 9.2). */
const GHOST_CHORD = 'Alt+Shift+Enter';

/** A shortcut in bare ink, the Mac's glyphs set as a menu sets them (⇧⌘A); a screen reader hears the keys by name
 * ("Shift Command A"). No tooltip: the bar's panes are shaped by the host, and a popover would be cut off. */
function Keys({keys, className}: {keys: readonly Key[]; className?: string}) {
  return (
    <span className={className ? `bar__keys ${className}` : 'bar__keys'} dir="ltr">
      <span className="bar__spoken">{spokenKeys(keys)}</span>
      <kbd aria-hidden>{keys.map(key => key.glyph).join('')}</kbd>
    </span>
  );
}

/** A passage with the words found in it lit where they stand. */
function Marked({text, marks}: {text: string; marks: readonly (readonly [number, number])[]}) {
  const parts: ReactNode[] = [];
  let at = 0;
  for (const [start, end] of marks) {
    if (start > at) parts.push(text.slice(at, start));
    parts.push(<mark key={start}>{text.slice(start, end)}</mark>);
    at = end;
  }
  parts.push(text.slice(at));
  return <>{parts}</>;
}

/** "In messages" while it looks: two rows the shape of what is coming, and the words for a screen reader. */
function Looking({label}: {label: string}) {
  return (
    <div className="bar__looking" role="status">
      <span className="bar__spoken">{label}</span>
      {[0, 1].map(row => (
        <span key={row} className="bar__ghost-row" aria-hidden>
          <span className="bar__ghost-icon" />
          <span className="bar__lines">
            <span className="bar__ghost-line" data-width={row ? 'short' : 'long'} />
            <span className="bar__ghost-line" data-width="passage" />
          </span>
        </span>
      ))}
    </div>
  );
}

const LOADED_FAVICONS_MAX = 512;
const loadedFavicons = new Set<string>();
function rememberFavicon(url: string) {
  if (loadedFavicons.has(url)) return;
  if (loadedFavicons.size >= LOADED_FAVICONS_MAX) {
    const oldest = loadedFavicons.values().next().value;
    if (oldest !== undefined) loadedFavicons.delete(oldest);
  }
  loadedFavicons.add(url);
}

function ItemIcon({item}: {item: Item}) {
  const faviconUrl = 'faviconUrl' in item ? item.faviconUrl : undefined;
  const [loadedUrl, setLoadedUrl] = useState<string | undefined>(() => (faviconUrl && loadedFavicons.has(faviconUrl) ? faviconUrl : undefined));
  if (item.kind === 'aux-space') {
    if (item.glyphUrl) return <span className="bar__glyph" style={{maskImage: `url(${JSON.stringify(item.glyphUrl)})`}} />;
    return item.emoji ? <span>{item.emoji}</span> : <span className="bar__dot" />;
  }
  if (item.kind === 'aux-scope') {
    const ScopeIcon = SCOPE_ICONS[item.scope];
    return <ScopeIcon {...ICON} />;
  }
  if (item.kind === 'aux-answer') return <span>=</span>;
  if (item.kind === 'aux-command') return <span>⌘</span>;
  if (item.kind === 'aux-new-blank-tab') return <Plus {...ICON} />;
  if (item.kind === 'aux-navigate') return item.opensAddress ? <ArrowUpRight {...ICON} /> : <Search {...ICON} />;
  if (item.kind === 'chat' && item.isProject) return <FolderClosed {...ICON} />;
  if (item.kind === 'chat' || item.kind === 'aux-ask-query') return <MessageCircle {...ICON} />;
  if (item.kind === 'aux-message') return <TextQuote {...ICON} />;
  if (item.kind === 'aux-chat-action') return item.menuKey ? <Ellipsis {...ICON} /> : <CornerDownRight {...ICON} />;
  if (item.kind === 'native-session') return <Suspense fallback={<Blocks {...ICON} />}><ToolMark tool={item.tool} size={18} /></Suspense>;
  if (item.kind === 'aux-continue') return <History {...ICON} />;
  if (item.kind === 'memory') return <Brain {...ICON} />;
  if (item.kind === 'aux-playbook' || item.kind === 'aux-playbook-submit' || item.kind === 'aux-playbook-rerun' || item.kind === 'aux-playbook-open-url' || item.kind === 'aux-playbook-copy' || item.kind === 'aux-playbook-view-settings') return <Zap {...ICON} />;
  if (item.kind === 'aux-teach-toggle') return <CircleDot {...ICON} />;
  const Fallback = FALLBACK_ICONS[item.kind] ?? ArrowUpRight;
  const isLoaded = faviconUrl !== undefined && (loadedUrl === faviconUrl || loadedFavicons.has(faviconUrl));
  return (
    <>
      {isLoaded ? null : <Fallback {...ICON} />}
      {faviconUrl ? (
        <img
          className="bar__favicon"
          src={faviconUrl}
          alt=""
          draggable={false}
          hidden={!isLoaded}
          onLoad={() => {
            rememberFavicon(faviconUrl);
            setLoadedUrl(faviconUrl);
          }}
        />
      ) : null}
    </>
  );
}

export function TabSearch({bar}: {bar: Bar}) {
  const state = useSyncExternalStore(bar.subscribe, bar.getState);
  const presented = bar.present();
  const {items, selectedItem, placeholder, scope, showsTabHint, isAsking, showsGhost, ghost, opensInGhost, completion} = presented;
  // While a search has nothing to list yet, the panel keeps its size and the last answer fades in it, out of reach,
  // rather than closing and opening again around the wait. Each opening of the bar starts without one.
  const answered = useRef<{generation: string | undefined; scope: Scope | undefined; sections: typeof presented.sections; showsNoResults: boolean} | undefined>(undefined);
  const generation = state.context?.generation;
  const isBare = presented.sections.length === 0 && !presented.showsNoResults && !state.error;
  const held = isBare && presented.isSearching && answered.current?.generation === generation ? answered.current : undefined;
  const {sections, showsNoResults} = held ?? presented;
  const listScope = held ? held.scope : scope;
  useLayoutEffect(() => {
    if (!held) answered.current = isBare ? undefined : {generation, scope, sections, showsNoResults};
  });
  const fieldElement = useRef<HTMLInputElement>(null);
  const ghostToggle = useRef<HTMLButtonElement>(null);
  const selectedRow = useRef<HTMLLIElement>(null);
  const notice = useRef<HTMLParagraphElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const highlight = useRef<HTMLDivElement>(null);
  const hasPanel = sections.length > 0 || state.error !== '' || showsNoResults;
  const isIncognito = state.context?.incognito === true;
  const LeadIcon = scope ? SCOPE_ICONS[scope] : isIncognito ? Ghost : Search;

  useEffect(() => {
    if (scope === 'sessions') void loadToolMarks().catch(() => {});
  }, [scope]);

  // A fresh renderer can paint the highlighted row before the next animation
  // frame. Give the editor any unclaimed page focus in that same commit.
  useLayoutEffect(() => {
    if (state.context && !state.context.nativeInput.active && document.activeElement === document.body) {
      fieldElement.current?.focus({preventScroll: true});
    }
  }, [state.context]);

  useLayoutEffect(() => {
    const closeShortcut = (event: KeyboardEvent) => {
      if (!isCloseShortcut(event)) return;
      event.preventDefault();
      event.stopPropagation();
      window.close();
    };
    // A show fires focus, pageshow and visibilitychange: one refresh, on the next frame, answers all of them.
    let frame: number | undefined;
    const refresh = () => void (frame ??= requestAnimationFrame(() => ((frame = undefined), bar.refresh())));
    const stop = bar.start();
    window.addEventListener('keydown', closeShortcut, true);
    window.addEventListener('focus', refresh);
    window.addEventListener('pageshow', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      stop();
      if (frame !== undefined) cancelAnimationFrame(frame);
      window.removeEventListener('keydown', closeShortcut, true);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('pageshow', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [bar]);

  // The native sheet follows the results height with the field held still.
  useEffect(() => {
    const element = panel.current!;
    let lastHeight: number | undefined;
    const observer = new ResizeObserver(([size]) => {
      const height = Math.round(size!.borderBoxSize[0]!.blockSize);
      if (height === lastHeight) return;
      lastHeight = height;
      bar.layout(height);
    });
    observer.observe(element, {box: 'border-box'});
    return () => observer.disconnect();
  }, [bar]);

  // The transparent area below the sheet dismisses it like a click outside.
  useEffect(() => {
    const press = (event: MouseEvent) => {
      const box = (selector: string) => document.querySelector(selector)?.getBoundingClientRect();
      if (isAway(event.clientX, event.clientY, [box('.bar__capsule'), box('.bar__panel:not([hidden])')])) window.close();
    };
    document.addEventListener('mousedown', press);
    return () => document.removeEventListener('mousedown', press);
  }, []);
  useEffect(() => {
    const nearest = {block: 'nearest', container: 'nearest'} as const;
    selectedRow.current?.scrollIntoView(nearest);
  }, [selectedItem?.id]);
  // Going into a scope or out of it is another list: it settles in from just below, as one.
  const results = useRef<HTMLDivElement>(null);
  const shownScope = useRef(listScope);
  useLayoutEffect(() => {
    if (shownScope.current === listScope) return;
    shownScope.current = listScope;
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const settling = results.current!.animate({opacity: [0, 1], translate: ['0 4px', '0 0']}, {duration: 160, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)'});
    return () => settling.cancel();
  }, [listScope]);
  // One selection wash for the whole list, which glides from row to row within one list; it takes its first place,
  // and any place after the list is rebuilt under it (a keystroke, a new opening), without moving.
  const placed = useRef<{id: string | undefined; items: readonly Item[]} | undefined>(undefined);
  useLayoutEffect(() => {
    const wash = highlight.current!;
    const row = selectedRow.current;
    if (!row) {
      wash.hidden = true;
      placed.current = undefined;
      return;
    }
    const glide = placed.current !== undefined && placed.current.items === items && placed.current.id !== selectedItem?.id && !wash.hidden;
    wash.dataset.glide = String(glide);
    wash.hidden = false;
    wash.style.transform = `translateY(${row.offsetTop}px)`;
    wash.style.height = `${row.offsetHeight}px`;
    placed.current = {id: selectedItem?.id, items};
  });
  // An error sits under the sections, which may be below the fold of a long list.
  useEffect(() => {
    notice.current?.scrollIntoView({block: 'nearest'});
  }, [state.error]);

  return (
    <main
      className="bar"
      onMouseDown={event => {
        // Non-interactive parts of the sheet belong to the editor. Let the browser handle
        // selection, paste and undo in the real field, even after a press on the magnifier.
        if (event.button !== 0 || event.defaultPrevented || !(event.target instanceof Element)) return;
        if (event.target.closest('input, button, a, [draggable="true"]')) return;
        event.preventDefault();
        fieldElement.current?.focus({preventScroll: true});
      }}
    >
      <header className="bar__capsule">
        {isAsking ? (
          <svg className="bar__lead bar__lead--aux" viewBox={MARK_VIEW_BOX} width={20} height={20} fill="currentColor" aria-hidden>
            {MARK_PATHS.map(d => (
              <path key={d} d={d} />
            ))}
          </svg>
        ) : (
          <LeadIcon className="bar__lead" data-scoped={scope !== undefined} size={20} strokeWidth={1.75} aria-hidden />
        )}
        <span className="bar__entry">
          <input
            ref={fieldElement}
            id="bar-field"
            className="bar__field"
            dir={state.field ? 'auto' : undefined}
            role="combobox"
            aria-expanded={hasPanel}
            aria-controls="bar-results"
            aria-activedescendant={selectedItem?.id}
            aria-autocomplete="both"
            aria-label={placeholder}
            placeholder={placeholder}
            spellCheck={false}
            autoCorrect="off"
            autoCapitalize="off"
            value={state.field}
            onFocus={bar.fieldFocused}
            onChange={event => bar.typed(event.target.value, (event.nativeEvent as InputEvent).isComposing)}
            onCompositionEnd={event => bar.compositionEnded(event.currentTarget.value)}
            onKeyDown={event => {
              const press = event.nativeEvent;
              const field = event.currentTarget;
              const isCaretAtEnd = field.selectionStart === field.value.length && field.selectionEnd === field.value.length;
              if (bar.ghostKey(press)) {
                event.preventDefault();
                ghostToggle.current?.focus();
                return;
              }
              if (bar.askKey(press) || bar.switcherKey(press) || bar.completionKey(press, isCaretAtEnd)) {
                event.preventDefault();
                return;
              }
              if (!press.isComposing && bar.scopeKey(press)) {
                event.preventDefault();
                return;
              }
              const intent = fieldKeyIntent(press);
              if (!intent) return;
              event.preventDefault();
              if (intent === 'commit') void bar.commitSelected(press.altKey && press.shiftKey, press.metaKey && !press.altKey && !press.ctrlKey && !press.shiftKey);
              else bar.step(intent === 'next' ? 1 : -1);
            }}
          />
          {/* The rest of the site's address after the caret, as the address field shows it: → takes it, Return opens it. */}
          {completion ? (
            <span className="bar__completion" dir="auto" aria-hidden>
              <span className="bar__typed">{state.field}</span>
              {completion.slice(state.field.length)}
            </span>
          ) : null}
        </span>
        {/* Which way Tab goes, once it has something to go with: asking Aux about what is typed, or back to searching. An
            empty field, or one holding only the address ⌘L put in it, says nothing; Tab still asks from it. */}
        {showsTabHint ? (
          <span className="bar__tab-hint" data-asking={isAsking || undefined}>
            <Keys keys={chordKeys('Tab')} className="bar__cap" />
            {isAsking ? bar.text('actionSearch') : bar.text('askAux')}
          </span>
        ) : null}
        {/* The Ghost toggle: what opens from here opens in a clean room (section 9.2). Like the Tab hint it comes in once
            something is typed, and stays while it is on. A press keeps the keys in the field; Shift-Tab from the field
            reaches it, since Tab asks. Its tip is the system's (`title`): a popover would be cut off by the host's shapes.
            A press, by the pointer or the keyboard, hands the focus back to the field, so Return then opens the row. */}
        {showsGhost ? (
          <button
            ref={ghostToggle}
            className="bar__ghost"
            type="button"
            aria-pressed={ghost}
            aria-label={bar.text('ghost')}
            aria-keyshortcuts={GHOST_CHORD}
            title={`${bar.text('ghostAbout')}\n${bar.text('ghostShortcut', chordKeys(GHOST_CHORD).map(key => key.glyph).join(''))}`}
            onMouseDown={event => event.preventDefault()}
            onClick={() => {
              bar.toggleGhost();
              fieldElement.current?.focus();
            }}
          >
            <Ghost size={16} strokeWidth={1.75} aria-hidden />
            {ghost ? bar.text('ghost') : null}
          </button>
        ) : null}
      </header>
      <div className="bar__panel" ref={panel} hidden={!hasPanel}>
        <div className="bar__results" ref={results} inert={held !== undefined} id="bar-results" role="listbox" aria-label={bar.text('results')}>
          <div className="bar__highlight" ref={highlight} aria-hidden hidden />
          {sections.map(section => (
            <section key={section.id} className="bar__section" role="group" aria-labelledby={section.title ? `bar-section-${section.id}` : undefined} aria-busy={section.isLoading || undefined}>
              {section.title ? (
                <h2 className="bar__heading" id={`bar-section-${section.id}`}>
                  {section.title}
                </h2>
              ) : null}
              {section.isLoading ? <Looking label={bar.text('searchingMessages')} /> : null}
              <ul className="bar__rows" hidden={section.isLoading}>
                {section.items.map(item => {
                  const isSelected = item === selectedItem;
                  const file = item.kind === 'aux-file' && item.file.available ? item.file : undefined;
                  return (
                    <li
                      key={item.id}
                      id={item.id}
                      ref={isSelected ? selectedRow : undefined}
                      className="bar__row"
                      role="option"
                      aria-selected={isSelected}
                      data-selected={isSelected}
                      data-kind={item.kind}
                      data-destructive={(item.kind === 'aux-chat-action' && item.isDestructive) || undefined}
                      draggable={file !== undefined}
                      onDragStart={event => {
                        // The browser's own drag would carry text; the host starts a drag of the file itself.
                        event.preventDefault();
                        if (file) void bar.dragFile(file);
                      }}
                      // Updating results under a still pointer must not change the selection.
                      onPointerMove={event => {
                        if (!isSelected && (event.movementX || event.movementY)) bar.select(item);
                      }}
                      onClick={() => void bar.commit(item)}
                    >
                      <span className="bar__icon">
                        <ItemIcon item={item} />
                      </span>
                      {item.marks ? (
                        // The time sits on the title's line, so the passage found gets the row's whole width.
                        <span className="bar__lines">
                          <span className="bar__head">
                            <span className="bar__title">{item.title}</span>
                            {item.timeLabel ? <span className="bar__time">{item.timeLabel}</span> : null}
                          </span>
                          <span className="bar__passage" dir="auto">
                            <Marked text={item.subtitle ?? ''} marks={item.marks} />
                          </span>
                        </span>
                      ) : (
                        <>
                          <span className="bar__title">{item.title}</span>
                          {item.subtitle ? <span className="bar__subtitle" dir="auto">{item.subtitle}</span> : null}
                        </>
                      )}
                      {item.timeLabel && !item.marks ? <span className="bar__time">{item.timeLabel}</span> : null}
                      {item.hint ? <Keys keys={drawnKeys(item.hint)} className={item.kind === 'aux-scope' ? 'bar__hints bar__cap' : 'bar__hints'} /> : null}
                      {item.kind === 'aux-chat-action' && item.chord ? <Keys keys={chordKeys(item.chord)} className="bar__hints" /> : null}
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
          {state.error ? (
            <p ref={notice} className="bar__notice" role="alert">
              {state.error}
            </p>
          ) : null}
          {showsNoResults ? <p className="bar__notice">{bar.text('noResults')}</p> : null}
        </div>
        <footer className="bar__footer">
          <button className="bar__feedback" type="button" onClick={() => void bar.openFeedback()}>
            <MessageSquare size={16} strokeWidth={1.75} aria-hidden />
            {bar.text('submitFeedback')}
          </button>
          {selectedItem?.kind === 'native-session' ? (
            <span className="bar__action bar__action--secondary">
              {bar.text('actionPreview')}
              <Keys keys={chordKeys('Meta+Enter')} className="bar__cap" />
            </span>
          ) : null}
          {selectedItem?.actionLabel ? (
            <span className="bar__action">
              {opensInGhost ? bar.text('actionOpenInGhost') : selectedItem.actionLabel}
              <span className="bar__cap" aria-hidden>
                <CornerDownLeft size={12} strokeWidth={2} />
              </span>
            </span>
          ) : null}
        </footer>
      </div>
    </main>
  );
}
