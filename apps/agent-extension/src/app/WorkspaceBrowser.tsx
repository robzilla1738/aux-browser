import {ArrowLeft, ArrowRight, CornerDownLeft, Globe, Minimize2, RotateCw, Search, X} from 'lucide-react';
import {useCallback, useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState} from 'react';
import {rowWords} from '../newtab/omnibox/match.ts';
import {t} from '../strings/t.ts';
import {useWorkspaceSuggestions, workspaceDestination, type WorkspaceDestination, type WorkspaceOmnibox} from './workspace-search.ts';

export type WorkspaceBrowserState = {
  guestId: string; url: string; title: string; back: boolean; forward: boolean; loading: boolean; crashed: boolean; fullscreen: boolean; closing: boolean;
  /** The browser pushes later state changes itself, so this pane needn't keep polling for them. */
  stateEvents?: boolean;
};
type Navigation = 'navigate' | 'search' | 'back' | 'forward' | 'reload' | 'stop' | 'exitFullscreen';
export type WorkspaceBrowserCommand = (id: string, action: Navigation | 'open' | 'state' | 'close' | 'discard', destination?: WorkspaceDestination) => Promise<WorkspaceBrowserState>;
export type WorkspaceBrowserEvent = {id: string; action: 'focusAddress' | 'closed' | 'enterFullscreen' | 'exitFullscreen' | 'state'; state?: WorkspaceBrowserState};
export type SubscribeWorkspaceBrowser = (listener: (event: WorkspaceBrowserEvent) => void) => () => void;

export function WorkspaceBrowser({id, initial, command, subscribe, omnibox, isActive, isFullscreen, onFullscreen, onTitle}: {
  id: string; initial: WorkspaceDestination | undefined; command: WorkspaceBrowserCommand;
  subscribe: SubscribeWorkspaceBrowser | undefined; omnibox: WorkspaceOmnibox | undefined; isActive: boolean; isFullscreen: boolean;
  onFullscreen(fullscreen: boolean): void; onTitle(title: string): void;
}) {
  const [state, setState] = useState<WorkspaceBrowserState>();
  const [typed, setTyped] = useState<string>();
  const [error, setError] = useState('');
  const [readError, setReadError] = useState('');
  const [isNavigating, setNavigating] = useState(false);
  const [isAddressFocused, setAddressFocused] = useState(false);
  const [selectedUrl, select] = useState<string>();
  const field = useRef<HTMLInputElement>(null);
  const addressFocusPending = useRef(false);
  const destination = state?.url ?? (initial && ('url' in initial ? initial.url : initial.query)) ?? '';
  const address = typed ?? destination;
  const rows = useWorkspaceSuggestions(omnibox, address, isActive && isAddressFocused && !isFullscreen);
  const suggestionsId = useId();
  const selected = rows.findIndex(row => row.url === selectedUrl);
  const selectedRow = rows[selected];
  const opened = useRef(false);
  const revision = useRef(0);
  const inFlight = useRef<{revision: number; reply: Promise<WorkspaceBrowserState>} | undefined>(undefined);
  const pending = useRef(false);
  const eventDriven = useRef(false);
  const reports = useRef({onTitle, onFullscreen});
  reports.current = {onTitle, onFullscreen};
  const accept = useCallback((next: WorkspaceBrowserState) => {
    if (next.stateEvents) eventDriven.current = true;
    setState(before => before && Object.keys(next).every(key => before[key as keyof WorkspaceBrowserState] === next[key as keyof WorkspaceBrowserState]) ? before : next);
    reports.current.onTitle(next.title || (URL.parse(next.url)?.hostname ?? ''));
    reports.current.onFullscreen(next.fullscreen);
  }, []);

  useEffect(() => {
    if (!isActive) return;
    let disposed = false;
    let reading = false;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const isVisible = () => !disposed && document.visibilityState !== 'hidden';
    const later = (ms: number) => { if (isVisible()) timer = setTimeout(() => void read(), ms); };
    async function read() {
      clearTimeout(timer);
      if (!isVisible() || reading) return;
      if (pending.current) return later(180);
      const first = !opened.current;
      // A pane can be shown again before its native open has replied. Let the new effect observe
      // that reply without restarting a navigation that has yet to commit.
      const request = inFlight.current ??= {
        revision: revision.current,
        reply: Promise.resolve().then(() => command(id, first ? 'open' : 'state', first ? initial : undefined)),
      };
      let delay = 650;
      let failed = false;
      reading = true;
      try {
        const next = await request.reply;
        opened.current = true;
        failures = 0;
        if (isVisible() && revision.current === request.revision) {
          accept(next);
          setReadError('');
        }
        if (next.loading) delay = 180;
      } catch (cause) {
        failed = true;
        failures += 1;
        if (isVisible() && revision.current === request.revision) setReadError(cause instanceof Error ? cause.message : String(cause));
        delay = Math.min(650 * 2 ** failures, 5_000);
      } finally {
        if (inFlight.current === request) inFlight.current = undefined;
        reading = false;
        // Older native builds have no state events and still need polling. Once this build pushes state,
        // read again only when the pane reappears or a read itself failed.
        if (failed || !eventDriven.current) later(delay);
      }
    }
    const syncVisibility = () => { if (isVisible()) void read(); else clearTimeout(timer); };
    syncVisibility();
    document.addEventListener('visibilitychange', syncVisibility);
    return () => {
      disposed = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', syncVisibility);
    };
  }, [accept, command, id, initial, isActive]);

  const focusAddress = useCallback(() => {
    const input = field.current;
    addressFocusPending.current = !input;
    input?.focus();
    input?.select();
  }, []);
  const handleBrowserEvent = useEffectEvent((event: WorkspaceBrowserEvent) => {
    if (event.id !== id) return;
    if (event.action === 'focusAddress' && isActive) focusAddress();
    if (event.action === 'state' && event.state) {
      accept(event.state);
      setReadError('');
    }
  });
  useLayoutEffect(() => {
    if (!isActive) addressFocusPending.current = false;
    // The native focus request can precede the render that restores the address field.
    else if (!isFullscreen && addressFocusPending.current) focusAddress();
  }, [focusAddress, isActive, isFullscreen]);
  useEffect(() => {
    if (!isActive) {setTyped(undefined); select(undefined); setAddressFocused(false);}
    else if (!opened.current && !initial) field.current?.focus();
  }, [initial, isActive]);
  useEffect(() => {
    return subscribe?.(handleBrowserEvent);
  }, [subscribe]);

  async function act(action: Navigation, target?: WorkspaceDestination) {
    if (pending.current) return;
    pending.current = true;
    revision.current += 1;
    setNavigating(true);
    setError('');
    try {
      accept(await command(id, action, target));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      pending.current = false;
      setNavigating(false);
    }
  }

  function go(target: WorkspaceDestination | undefined) {
    if (!target) return setError(t('Enter a search or an HTTP or HTTPS address.'));
    setTyped(undefined);
    field.current?.blur();
    void act('url' in target ? 'navigate' : 'search', target);
  }
  const button = (label: string, Icon: typeof ArrowLeft, action: 'back' | 'forward' | 'stop' | 'reload', disabled: boolean) =>
    <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" title={label} aria-label={label} disabled={isNavigating || disabled} onClick={() => void act(action)}><Icon size={15} aria-hidden /></button>;

  return <div className="app-workspace-browser" hidden={!isActive}>
    {isFullscreen && <button type="button" className="kit-button kit-button--secondary app-workspace-browser__exit"
      onClick={() => void act('exitFullscreen')}><Minimize2 size={15} aria-hidden />{t('Exit full screen')}</button>}
    {!isFullscreen && <form className="app-workspace-browser__bar" aria-label={t('Browser navigation')}
      onBlur={event => {
        if (!event.relatedTarget || !event.currentTarget.contains(event.relatedTarget)) setTyped(undefined);
      }}
      onSubmit={event => {
        event.preventDefault();
        if (state && !isNavigating) go(selectedRow ?? workspaceDestination(address));
      }}>
      {button(t('Back'), ArrowLeft, 'back', !state?.back)}
      {button(t('Forward'), ArrowRight, 'forward', !state?.forward)}
      {state?.loading ? button(t('Stop loading'), X, 'stop', false) : button(t('Reload'), RotateCw, 'reload', !state?.url && !state?.crashed)}
      <div className="app-workspace-browser__address">
        <Globe size={14} aria-hidden />
        <input ref={field} dir={address ? 'auto' : undefined} role="combobox" aria-label={t('Address or search')} placeholder={t('Search or enter a URL')}
          aria-autocomplete="list" aria-expanded={rows.length > 0} aria-controls={rows.length ? suggestionsId : undefined}
          aria-activedescendant={selectedRow ? `${suggestionsId}-${selected}` : undefined}
          autoComplete="off" autoCapitalize="none" spellCheck={false} value={address} onFocus={event => {
            setAddressFocused(true);
            setTyped(address);
            event.currentTarget.select();
          }} onBlur={() => {setAddressFocused(false); select(undefined);}} onChange={event => {
            setTyped(event.target.value); select(undefined); setError('');
          }} onKeyDown={event => {
            if (event.key === 'Escape') {event.stopPropagation(); event.currentTarget.blur(); return;}
            if (!rows.length || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return;
            event.preventDefault();
            const delta = event.key === 'ArrowDown' ? 1 : -1;
            const index = selected >= 0 ? selected : delta > 0 ? -1 : 0;
            select(rows[(index + delta + rows.length) % rows.length]?.url);
          }} />
        <button type="submit" className="kit-button kit-button--ghost kit-button--icon-xs" disabled={!address.trim() || !state || isNavigating} aria-label={t('Go')}><CornerDownLeft size={14} aria-hidden /></button>
        {rows.length > 0 && <div id={suggestionsId} className="app-workspace-browser__suggestions" role="listbox" aria-label={t('Suggestions')}>
          {rows.map(({url, match}, index) => {
            const [title, description] = rowWords(match);
            const Icon = match.isSearchType ? Search : Globe;
            return <div key={url} id={`${suggestionsId}-${index}`} role="option" aria-selected={selected === index}
              onMouseDown={event => event.preventDefault()} onClick={() => go({url})}>
              <Icon size={15} aria-hidden /><span dir="auto">{title || url}</span>{description && <small dir={match.isSearchType ? 'auto' : 'ltr'}>{description}</small>}
            </div>;
          })}
        </div>}
      </div>
    </form>}
    {!isFullscreen && (error || readError) && <p role="alert">{error || readError}</p>}
    {state?.crashed ? <div className="app-panel__empty">
      <p>{t('This page stopped responding.')}</p>
      <button type="button" className="kit-button kit-button--secondary" disabled={isNavigating} onClick={() => void act('reload')}>{t('Reload page')}</button>
    </div> : state?.url && <embed key={state.guestId} type="application/x-chromium-surface-embed" data-content-id={state.guestId} data-allow-pinch-zoom="" title={state.title || t('Web page')} tabIndex={0} />}
  </div>;
}
