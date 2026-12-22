import {Bookmark, Clock, FolderOpen, Globe, History, Search, Sparkle, SquareMousePointer, X, type LucideIcon} from 'lucide-react';
import {memo, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties} from 'react';
import type {Omnibox} from '../omnibox/controller.ts';
import {runs} from '../omnibox/emphasis.ts';
import {isBookmark} from '../omnibox/arrange.ts';
import {rowWords, switchAction, type Match} from '../omnibox/match.ts';
import {scopeRow, type ScopeId} from '../omnibox/scopes.ts';
import {useFadeAway} from '../../kit/use-fade-away.ts';
import {tabIconOf} from '../../platform/favicon.ts';
import {t} from '../../strings/t.ts';

const SCOPE_ICONS: Record<ScopeId, LucideIcon> = {bookmark: Bookmark, gemini: Sparkle, history: History, tabs: FolderOpen};

export type Drawn = (part: string) => void;
const useBox = <Value,>(box: Omnibox, select: (state: ReturnType<Omnibox['state']['get']>) => Value) => useSyncExternalStore(box.state.subscribe, () => select(box.state.get()));

/** A run of a row's words with the typed letters emphasized, as wide as it is unemphasized (newtab.css). */
function Emphasized({text, typed, className, dir}: {text: string; typed: string; className: string; dir?: 'ltr' | 'auto'}) {
  return (
    <span className={className} dir={dir}>
      {runs(text, typed).map((run, index) => (run.isEmphasized ? <b key={index}>{run.text}</b> : run.text))}
    </span>
  );
}

function RowIcon({match}: {match: Match}) {
  const scope = scopeRow(match);
  if (scope) {
    const ScopeIcon = SCOPE_ICONS[scope.id];
    return <ScopeIcon size={18} strokeWidth={1.75} aria-hidden />;
  }
  // A page's row shows the icon for its destination from the browser's favicon store. An
  // icon the browser passes as bytes is drawn as given. So `imageUrl`, a search engine's own picture of what was typed,
  // is not drawn: there is no held copy of it.
  const icon = match.isSearchType ? undefined : tabIconOf({url: match.destinationUrl, faviconUrl: match.iconUrl});
  if (icon) return <img className="nt-row__favicon" src={icon} alt="" width={18} height={18} />;
  // A search the person made before is their history; a page with no icon to show is a place on the web.
  const Glyph = match.isSearchType ? (match.type === 'search-history' ? Clock : Search) : Globe;
  return <Glyph size={18} strokeWidth={1.75} aria-hidden />;
}

/** One row, in its place in the list. It is drawn again only when its match, the typed text or its selection changes. */
const Row = memo(function Row({box, match, index, typed, isSelected, onDrawn}: {box: Omnibox; match: Match; index: number; typed: string; isSelected: boolean; onDrawn: Drawn | undefined}) {
  onDrawn?.(`row:${index}`);
  const hasSwitch = switchAction(match) >= 0;
  const scope = scopeRow(match);
  // A scope's row reads its name and, second, its keyword.
  const [first, second] = scope ? [scope.name, `@${scope.id}`] : rowWords(match);
  return (
    <div
      id={`nt-row-${index}`}
      role="option"
      aria-selected={isSelected}
      className="nt-row"
      // A list that appears under a still pointer selects nothing: only real movement counts.
      onPointerMove={event => (event.movementX || event.movementY ? box.hover(index) : undefined)}
      onClick={() => box.click(index)}
    >
      <span className="nt-row__icon">
        <RowIcon match={match} />
      </span>
      <span className="nt-row__text">
        <Emphasized className="nt-row__first" text={first} typed={typed} dir="auto" />
        {/* The space is for whoever reads the row as text; the gap on screen is the second run's own. */}
        {second ? ' ' : null}
        {second ? <Emphasized className="nt-row__second" text={second} typed={typed} dir={scope || !match.isSearchType ? 'ltr' : 'auto'} /> : null}
      </span>
      {isBookmark(match) && !hasSwitch ? <Bookmark className="nt-row__kind" size={14} strokeWidth={1.75} role="img" aria-label={t('Bookmark')} /> : null}
      {hasSwitch ? (
        <button type="button" className="kit-button kit-button--outline kit-button--xs" tabIndex={-1} onClick={event => (event.stopPropagation(), box.action(index))}>
          <SquareMousePointer size={12} strokeWidth={1.75} aria-hidden />
          {t('Switch to this tab')}
        </button>
      ) : null}
      {match.supportsDeletion && isSelected ? (
        <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs kit-button--pill nt-row__delete" tabIndex={-1} aria-label={t('Delete suggestion')} onClick={event => (event.stopPropagation(), box.remove(index))}>
          <X size={14} strokeWidth={1.75} aria-hidden />
        </button>
      ) : null}
    </div>
  );
});

/** The list under the card, drawn only while the field has focus and there is a row. */
export function Results({box, typed, isFocused, onDrawn}: {box: Omnibox; typed: string; isFocused: boolean; onDrawn?: Drawn}) {
  const rows = useBox(box, state => state.rows);
  const selected = useBox(box, state => state.selected);
  const isBusy = useBox(box, state => state.isBusy);
  const isShown = isFocused && rows.length > 0;
  const list = useRef<HTMLDivElement>(null);
  useFadeAway(list, isShown);
  useLayoutEffect(() => {
    const node = list.current;
    const view = node?.ownerDocument.defaultView;
    if (!node || !view) return;
    const fit = () => node.style.setProperty('--aux-nt-room', `${Math.max(120, view.innerHeight - layoutTop(node) - 26)}px`);
    fit();
    view.addEventListener('resize', fit);
    return () => view.removeEventListener('resize', fit);
  }, [isShown]);
  const {floor, isGivingBack} = useTypingFloor(isShown ? rows.length : 0, typed);
  // Keep the previous rows in place while the next search resolves. Dropping
  // the list on every busy transition makes the popup vanish and jump back.
  if (!isShown) return null;
  return (
    // Pressing on the list does not take focus from the field.
    <div id="nt-list" role="listbox" aria-label={t('Suggestions')} aria-busy={isBusy} ref={list} className="nt-list" onPointerDown={event => event.preventDefault()} onPointerLeave={box.left}>
      <div className="nt-list__rows" data-giving-back={isGivingBack || undefined} style={{'--aux-nt-floor-rows': floor} as CSSProperties}>
        {/* Each place in the list keeps its row from one answer to the next (the browser's own list is drawn by place,
            too): a keystroke changes a row's words and icon in place, so nothing is taken out and put back. */}
        {rows.map((match, index) => (
          <Row key={index} box={box} match={match} index={index} typed={typed} isSelected={index === selected} onDrawn={onDrawn} />
        ))}
      </div>
    </div>
  );
}

/** An element's top in the page's layout, before any transform moves it: offsets add up through the offset parents. */
function layoutTop(node: HTMLElement): number {
  let top = 0;
  for (let at: HTMLElement | null = node; at; at = at.offsetParent as HTMLElement | null) top += at.offsetTop;
  return top;
}

/** How long after the last keystroke the list may get shorter: the browser's later answers for a word land within it. */
const TYPING_SETTLE_MS = 450;
function useTypingFloor(count: number, typed: string): {floor: number; isGivingBack: boolean} {
  const [floor, setFloor] = useState(count);
  const [isGivingBack, setGivingBack] = useState(false);
  const typedAt = useRef(0);
  useLayoutEffect(() => void (typedAt.current = performance.now()), [typed]);
  // A list that goes away keeps no room for the next.
  // Room is taken at once, under rows that are already there, and only given back with a transition.
  if (count > floor || (count === 0 && floor !== 0)) {
    setFloor(count);
    if (isGivingBack) setGivingBack(false);
  }
  useEffect(() => {
    if (count >= floor) return;
    const timer = setTimeout(() => (setGivingBack(true), setFloor(count)), Math.max(0, typedAt.current + TYPING_SETTLE_MS - performance.now()));
    return () => clearTimeout(timer);
  }, [count, floor, typed]);
  return {floor, isGivingBack};
}

export function ScopeChip({box}: {box: Omnibox}) {
  const scope = useBox(box, state => state.scope);
  if (!scope) return null;
  const ScopeIcon = scope.id ? SCOPE_ICONS[scope.id] : Search;
  return (
    <button type="button" className="nt-scope-chip" aria-label={t('Leave {1}', scope.name)} onPointerDown={event => event.preventDefault()} onClick={box.endScope}>
      <ScopeIcon size={16} strokeWidth={1.75} aria-hidden />
      {scope.name}
      <X size={14} strokeWidth={1.75} aria-hidden />
    </button>
  );
}

/** Over the field, with its metrics: the rest of the likeliest address, or the text of the row chosen from the keyboard. */
export function Overlay({box, typed, onDrawn}: {box: Omnibox; typed: string; onDrawn?: Drawn}) {
  const completion = useBox(box, state => state.completion);
  const shownText = useBox(box, state => state.shownText);
  onDrawn?.('overlay');
  if (shownText !== undefined) return <div className="nt-overlay__text nt-overlay__text--row">{shownText}</div>;
  if (!completion) return null;
  return (
    <div className="nt-overlay__text" aria-hidden>
      <span className="nt-overlay__typed">{typed}</span>
      <span className="nt-overlay__rest">{completion.slice(typed.length)}</span>
    </div>
  );
}
