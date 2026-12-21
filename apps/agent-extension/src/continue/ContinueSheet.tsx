import '../chat/view/chat.css';
import '../chat/composer/view/composer.css';
import './continue.css';
import {AppWindow, ArrowLeft, ArrowUpRight, Check, ChevronDown, Copy, Folder as FolderIcon, FolderTree, History, Layers, Radio, Search} from 'lucide-react';
import {useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode} from 'react';
import type {Message} from '../chat/messages.ts';
import {buildRows} from '../chat/rows.ts';
import {Conversation} from '../chat/view/Conversation.tsx';
import {Menu, ModelMenu} from '../chat/composer/view/Menus.tsx';
import type {AvailableModel, ModelChoice} from '../chat/composer/models.ts';
import {MenuShortcut, menuShortcutAttrs} from '../kit/menu-keys.ts';
import {groupState, groupToggled, ranged, toggled, NOTHING, type Selection} from '../kit/selection.ts';
import type {Daemon} from '../platform/daemon.ts';
import type {Subscribe} from '../platform/event-bus.ts';
import {Dialog, Skeleton} from '../settings/kit/Kit.tsx';
import {plainMessage, type Toaster} from '../settings/toasts.ts';
import {t} from '../strings/t.ts';
import {
  CHANGED_EVENT, continueBatches, folderFor, folderTools, isHeldElsewhere, joined, nativeSessions, orderedFolders, outcome, primaryLabel, sessionCount,
  sessionDetails, sessionTitle, shortDate, stateLabel, toolName, TOOLS, turnCount,
  type ContinueRequest, type Continued, type ContinueWith, type Folder, type NativeSession, type NativeSessions, type Scan, type SetupItem, type SetupScan, type ToolId,
} from './native-sessions.ts';
import {ToolMark, ToolMarks} from './ToolMark.tsx';

/** What the sheet needs from the page that shows it. */
export type SheetHost = {
  daemon: Daemon;
  accountId: number;
  toaster: Toaster;
  subscribe?: Subscribe | undefined;
  /** The Project the page is about, whose folder comes first. */
  projectId?: string | null | undefined;
  openChat(chatId: string): void;
  /** Where several continued chats are: the Chats page. */
  showChats(): void;
  /** False where opening a chat would leave what the person is doing (setup): one continued chat is then said in a toast too. */
  opensChats?: boolean;
  /** Told what continued, once Continue is done. */
  onContinued?(result: Continued): void;
};

const SEARCH_WAIT_MS = 250;
const ALL = '';

// ---- Reading

function useScan(api: NativeSessions, subscribe: Subscribe | undefined) {
  const [scan, setScan] = useState<Scan>();
  const [failed, setFailed] = useState<string>();
  const pending = useRef<AbortController | undefined>(undefined);
  const read = useCallback(async (refresh = false) => {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    try {
      const next = await api.scan(refresh, controller.signal);
      if (controller.signal.aborted) return;
      setScan(next);
      setFailed(undefined);
    } catch (failure) {
      if (!controller.signal.aborted) setFailed(plainMessage(failure, t('Aux couldn’t look for sessions.')));
    } finally {
      if (pending.current === controller) pending.current = undefined;
    }
  }, [api]);
  useEffect(() => {
    void read();
    return () => {
      pending.current?.abort();
      pending.current = undefined;
    };
  }, [read]);
  // The first look at every store takes a moment: the folders fill in as the daemon finds them.
  useEffect(() => {
    if (scan?.state !== 'scanning' || failed) return;
    const again = setTimeout(() => {
      if (!pending.current) void read();
    }, 1_000);
    return () => clearTimeout(again);
  }, [scan, failed, read]);
  useEffect(() => {
    return subscribe?.([CHANGED_EVENT], () => void read());
  }, [subscribe, read]);
  return {scan, failed, reread: (refresh = false) => (setFailed(undefined), void read(refresh))};
}

type Listing = {sessions: NativeSession[]; cursor?: string | undefined; isLoading: boolean; failed?: string | undefined; retryCursor?: string | undefined};
const LOADING: Listing = {sessions: [], isLoading: true};

function useSessions(api: NativeSessions, filter: {folder: string; tool: ToolId | typeof ALL; query: string}, scan: Scan | undefined) {
  const {folder, tool, query} = filter;
  const input = useMemo(() => ({...(folder ? {folder} : {}), ...(tool ? {tool} : {}), query}), [folder, tool, query, api]);
  const [result, setResult] = useState<Listing & {input: typeof input}>();
  const pending = useRef<AbortController | undefined>(undefined);
  const read = useCallback(async (cursor?: string) => {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setResult(current => current?.input === input
      ? {...current, isLoading: true, failed: undefined}
      : {...LOADING, input});
    try {
      const page = await api.list(cursor ? {...input, cursor} : input, controller.signal);
      if (controller.signal.aborted) return;
      setResult(current => ({
        input, cursor: page.cursor, isLoading: false,
        sessions: cursor && current?.input === input ? [...current.sessions, ...page.sessions] : page.sessions,
      }));
    } catch (failure) {
      if (controller.signal.aborted) return;
      const failed = plainMessage(failure, t('Aux couldn’t list these sessions.'));
      setResult(current => current?.input === input ? {...current, isLoading: false, failed, retryCursor: cursor} : current);
    } finally {
      if (pending.current === controller) pending.current = undefined;
    }
  }, [api, input]);
  // The daemon checks process ownership for each session listed. Wait for
  // actual rows and avoid relisting while a partial scan has not changed.
  const revision = scan?.state === 'scanning' ? scan.folders.reduce((sum, folder) => sum + folder.total, 0) : scan;
  useEffect(() => {
    if (!revision) return;
    void read();
    return () => pending.current?.abort();
  }, [read, revision]);
  // Hide the old filter synchronously, including its implicit selection and cursor.
  const listing = revision && result?.input === input ? result : LOADING;
  return {...listing, more: () => void read(listing.cursor), retry: () => void read(listing.retryCursor)};
}

type Preview = {key: string; messages: Message[]; cursor?: string | undefined; total: number; isLoading: boolean; failed?: string | undefined};

/** The previewed session's newest page, and earlier pages as the transcript asks for them. */
function usePreview(api: NativeSessions, key: string | undefined) {
  const [preview, setPreview] = useState<Preview>();
  const pending = useRef<AbortController | undefined>(undefined);
  const read = useCallback(async (cursor?: string) => {
    if (!key || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setPreview(current => cursor && current?.key === key
      ? {...current, isLoading: true, failed: undefined}
      : {key, messages: [], total: 0, isLoading: true});
    try {
      const page = await api.read(key, cursor, controller.signal);
      if (controller.signal.aborted) return;
      const messages = page.messages as Message[];
      setPreview(current => ({
        key, cursor: page.cursor, total: page.total, isLoading: false,
        messages: cursor && current?.key === key ? [...messages, ...current.messages] : messages,
      }));
    } catch (failure) {
      if (controller.signal.aborted) return;
      const failed = plainMessage(failure, cursor ? t('Aux couldn’t read the earlier messages.') : t('Aux couldn’t read this session.'));
      setPreview(current => current?.key === key ? {...current, isLoading: false, failed} : current);
    } finally {
      if (pending.current === controller) pending.current = undefined;
    }
  }, [api, key]);
  useEffect(() => {
    if (key) void read();
    else setPreview(undefined);
    return () => {
      pending.current?.abort();
      pending.current = undefined;
    };
  }, [key, read]);
  return {
    preview: preview?.key === key ? preview : undefined,
    loadEarlier: async () => { if (preview?.cursor) await read(preview.cursor); },
    retry: () => void read(),
  };
}

// ---- The sheet

export function ContinueSheet({host, request, onClose}: {host: SheetHost; request: ContinueRequest; onClose(): void}) {
  const api = useMemo(() => nativeSessions(host.daemon, host.accountId), [host.daemon, host.accountId]);
  const [tab, setTab] = useState<'sessions' | 'setup'>('sessions');
  const {scan, failed: scanFailed, reread} = useScan(api, host.subscribe);
  const folders = useMemo(() => orderedFolders(scan?.folders ?? [], host.projectId), [scan?.folders, host.projectId]);
  const [folder, setFolder] = useState<string>();
  // The folder asked for, else the Project's, once the scan has found it; else every folder.
  useEffect(() => {
    if (folder !== undefined || !scan) return;
    const asked = folderFor(scan.folders, request.folder) ?? scan.folders.find(each => host.projectId && each.projectId === host.projectId);
    if (asked || scan.state === 'ready') setFolder(asked?.key ?? ALL);
  }, [scan, folder]);
  const [tool, setTool] = useState<ToolId | typeof ALL>(() => (request.tool && request.tool in TOOLS ? (request.tool as ToolId) : ALL));
  const [typed, setTyped] = useState('');
  const [query, setQuery] = useState('');
  useEffect(() => {
    const wait = setTimeout(() => setQuery(typed), SEARCH_WAIT_MS);
    return () => clearTimeout(wait);
  }, [typed]);
  const listing = useSessions(api, {folder: folder ?? ALL, tool, query: query.trim()}, typed.trim() === query.trim() ? scan : undefined);
  const order = useMemo(() => listing.sessions.map(session => session.key), [listing.sessions]);
  const [selection, setSelection] = useState<Selection>(() => (request.session ? {ids: new Set([request.session]), anchor: request.session} : NOTHING));
  /** Every session chosen so far, by key, so a choice survives another folder or search. */
  const known = useRef(new Map<string, NativeSession>());
  for (const session of listing.sessions) known.current.set(session.key, session);
  const chosen = [...selection.ids].flatMap(key => known.current.get(key) ?? []);
  const [held, setHeld] = useState<ReadonlyMap<string, 'follow' | 'copy'>>(new Map());
  const [previewed, setPreviewed] = useState<string | undefined>(request.session);
  // The first listed session is previewed until the person picks one, and again when the one previewed leaves the list.
  useEffect(() => {
    if (listing.isLoading && !listing.sessions.length) return;
    if (!previewed || !order.includes(previewed)) setPreviewed(order[0]);
  }, [order]);
  const [isPreviewOpen, setPreviewOpen] = useState(request.session !== undefined);
  // In narrow sheets a preview replaces the list. A new filter must
  // return to the list so empty states and retries remain reachable.
  const chooseFolder = (key: string) => {
    setPreviewOpen(false);
    setFolder(key);
  };
  const chooseTool = (id: ToolId | typeof ALL) => {
    setPreviewOpen(false);
    setTool(id);
  };
  const [mode, setMode] = useState<'same' | 'copy'>('same');
  const [model, setModel] = useState<ModelChoice>();
  const [available, setAvailable] = useState<AvailableModel[]>();
  useEffect(() => void host.daemon.query('models.listAvailable', {accountId: host.accountId}).then(found => setAvailable(found as AvailableModel[]), () => setAvailable([])), [host.daemon, host.accountId]);
  const [isBusy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const list = useRef<HTMLUListElement>(null);
  const setupState = useSetup(api, host, tab === 'setup');

  const go = async (keys: readonly NativeSession[]) => {
    if (!keys.length || isBusy) return;
    setBusy(true);
    setError(undefined);
    const withModel: ContinueWith | undefined = model ? {provider: model.provider, modelId: model.modelId} : undefined;
    try {
      // A failed Follow request must not hide a successful Continue or
      // Copy. Keep each batch's outcome, including transport failures.
      const result = joined(await Promise.all(continueBatches(keys, mode, held).map(async batch => {
        try {
          return await api.continue(batch.keys, batch.mode, withModel);
        } catch (failure) {
          const reason = plainMessage(failure, t('Aux couldn’t continue these sessions.'));
          return {chats: [], failed: batch.keys.map(key => ({key, reason}))};
        }
      })));
      if (!result.chats.length) {
        setError(result.failed.length === 1 ? plainMessage(new Error(result.failed[0]!.reason), t('The session couldn’t continue in Aux.')) : t('None of these sessions could continue in Aux.'));
        return setBusy(false);
      }
      host.onContinued?.(result);
      const said = outcome(result, host.opensChats !== false);
      if (result.failed.length) {
        const ids = new Set(result.failed.map(item => item.key));
        setSelection({ids, anchor: result.failed[0]!.key});
        setError([said.toast?.title, said.toast?.description].filter(Boolean).join(' · '));
        setBusy(false);
        // The ones that continued say In Aux, each with its chat to open.
        reread();
        return;
      }
      onClose();
      if (said.opens) return host.openChat(said.opens);
      if (said.toast) host.toaster.show({kind: said.toast.kind, title: said.toast.title, ...(said.toast.description ? {description: said.toast.description} : {}), ...(said.toast.showsChats ? {action: {label: t('Show'), run: host.showChats}} : {})});
    } catch (failure) {
      setError(plainMessage(failure, t('Aux couldn’t continue these sessions.')));
      setBusy(false);
    }
  };

  const focusRow = (key: string | undefined) => key && list.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"] .continue-row__main`)?.focus();
  const press = (key: string, keys: {shiftKey?: boolean; metaKey?: boolean}) => setSelection(current => (keys.shiftKey ? ranged(current, order, key) : toggled(current, key)));
  const onListKey = (event: KeyboardEvent<HTMLUListElement>) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>('[data-key]');
    const key = row?.dataset.key;
    if (!key || (event.target as HTMLElement).closest('.continue-row__end')) return;
    const at = order.indexOf(key);
    const move = (to: number) => {
      const next = order[Math.max(0, Math.min(order.length - 1, to))];
      if (!next) return;
      event.preventDefault();
      if (event.shiftKey) setSelection(current => ranged({...current, anchor: current.anchor ?? key}, order, next));
      setPreviewed(next);
      focusRow(next);
    };
    if (event.key === 'ArrowDown') return move(at + 1);
    if (event.key === 'ArrowUp') return move(at - 1);
    if (event.key === 'Home') return move(0);
    if (event.key === 'End') return move(order.length - 1);
    if (event.key === ' ' && (event.target as HTMLElement).matches('.continue-row__main')) return (event.preventDefault(), press(key, event));
    if (event.key === 'Enter' && (event.target as HTMLElement).matches('.continue-row__main')) {
      event.preventDefault();
      return void go(chosen.length ? chosen : listing.sessions.filter(session => session.key === key));
    }
  };
  // ⌘A chooses every session listed, as it selects all in a list anywhere on the Mac; not while typing.
  const onSheetKey = (event: KeyboardEvent<HTMLElement>) => {
    if (tab !== 'sessions' || !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'a' || (event.target as HTMLElement).matches('input:not([type="checkbox"]), textarea')) return;
    event.preventDefault();
    setSelection(current => ({...current, ids: new Set([...current.ids, ...order])}));
  };

  const toolChoices = (scan?.tools ?? []).filter(each => each.sessions > 0);
  const unreadable = (scan?.tools ?? []).filter(each => each.error && (!tool || tool === each.tool));
  const isScanning = !scan || (scan.state === 'scanning' && !scan.folders.length);
  const isEmpty = scan?.state === 'ready' && !scan.folders.length && !unreadable.length;
  const shownFolder = folders.find(each => each.key === folder);
  const previewSession = listing.sessions.find(session => session.key === previewed);
  const count = chosen.length;

  const footer =
    tab === 'sessions' ? (
      <>
        <span className="continue-sheet__with">
          <span className="continue-sheet__with-label">{t('Continue with')}</span>
          <ModelMenu available={available} current={model} onChoose={setModel} onEffort={setModel}
            other={{label: t('Same tool'), hint: t('Goes on in its own tool and login.'), mark: <History size={16} strokeWidth={1.75} aria-hidden />, isChosen: !model, onChoose: () => setModel(undefined)}} />
        </span>
        <button type="button" className="kit-button kit-button--secondary" onClick={onClose}>
          {t('Close')}
        </button>
        <div className="continue-split">
          <button type="button" className="kit-button kit-button--default" disabled={(!count && !previewSession) || isBusy} aria-busy={isBusy} onClick={() => void go(count ? chosen : previewSession ? [previewSession] : [])}>
            {mode === 'copy' ? <Copy size={16} strokeWidth={1.75} aria-hidden /> : null}
            {primaryLabel(count, mode)}
          </button>
          <Menu label={t('Ways to continue')} icon={ChevronDown} iconSize={16} isIconOnly width={264} isDisabled={isBusy || (!count && !previewSession)} placement="below-end" triggerClassName="kit-button kit-button--default kit-button--icon">
            <div className="kit-menu__label">{t('Continue')}</div>
            <div role="radiogroup" aria-label={t('Continue')}>
              <ModeItem isChosen={mode === 'same'} label={t('Continue the session')} hint={t('The same session, in Aux and in its tool.')} shortcutKey="c" onChoose={() => setMode('same')} />
              <ModeItem isChosen={mode === 'copy'} label={t('Copy instead')} hint={t('A copy to go on with. The original stays as it was.')} shortcutKey="o" onChoose={() => setMode('copy')} />
            </div>
          </Menu>
        </div>
      </>
    ) : (
      <>
        <button type="button" className="kit-button kit-button--secondary" onClick={onClose}>
          {t('Close')}
        </button>
        <button type="button" className="kit-button kit-button--default" disabled={!setupState.chosen.ids.size || setupState.isBusy} aria-busy={setupState.isBusy} onClick={() => void setupState.bring()}>
          {setupState.chosen.ids.size === 1 ? t('Bring over 1 item') : setupState.chosen.ids.size ? t('Bring over {1} items', setupState.chosen.ids.size) : t('Bring over')}
        </button>
      </>
    );

  return (
    <Dialog title={t('Continue in Aux')} isOpen onClose={onClose} width={920} className="continue-sheet" error={tab === 'sessions' ? error : setupState.error} footer={footer}>
      <div className="continue-sheet__tabs" role="tablist" aria-label={t('Continue in Aux')}>
        {(['sessions', 'setup'] as const).map(each => (
          <button key={each} type="button" role="tab" id={`continue-tab-${each}`} aria-controls={`continue-panel-${each}`} aria-selected={tab === each} tabIndex={tab === each ? 0 : -1}
            onClick={() => setTab(each)} onKeyDown={event => (['ArrowLeft', 'ArrowRight'].includes(event.key) ? (event.preventDefault(), setTab(each === 'sessions' ? 'setup' : 'sessions'), (event.currentTarget.parentElement!.querySelector<HTMLElement>(`[aria-selected="false"]`))?.focus()) : undefined)}>
            {each === 'sessions' ? t('Sessions') : t('Setup')}
          </button>
        ))}
      </div>
      {tab === 'setup' ? (
        <SetupPanel state={setupState} />
      ) : (
        <div className="continue-sheet__body" id="continue-panel-sessions" role="tabpanel" aria-labelledby="continue-tab-sessions" data-previewing={(isPreviewOpen && !!previewSession) || undefined} onKeyDown={onSheetKey}>
          <div className="continue-toolbar">
            <label className="continue-search">
              <Search size={16} strokeWidth={1.75} aria-hidden />
              <input type="search" data-autofocus value={typed} placeholder={t('Search sessions')} aria-label={t('Search sessions')} onChange={event => {setPreviewOpen(false); setTyped(event.target.value);}} />
            </label>
            <span className="continue-toolbar__folder">
              <Menu label={shownFolder?.name ?? t('All folders')} icon={FolderIcon} iconSize={16} width={280} triggerClassName="kit-button kit-button--ghost kit-button--sm kit-button--pill composer-trigger">
                <FolderChoices folders={folders} total={scan?.folders.reduce((sum, each) => sum + each.total, 0) ?? 0} chosen={folder ?? ALL} projectId={host.projectId} isMenu onChoose={chooseFolder} />
              </Menu>
            </span>
            <Menu label={tool ? toolName(tool) : t('All tools')} mark={tool ? <ToolMark tool={tool} size={16} /> : <Layers size={16} strokeWidth={1.75} aria-hidden />} width={240} triggerClassName="kit-button kit-button--ghost kit-button--sm kit-button--pill composer-trigger continue-toolbar__tool">
              <div role="radiogroup" aria-label={t('Tool')}>
                <ChoiceItem isChosen={!tool} mark={<Layers size={16} strokeWidth={1.75} aria-hidden />} label={t('All tools')} onChoose={() => chooseTool(ALL)} />
                {toolChoices.map(each => (
                  <ChoiceItem key={each.tool} isChosen={tool === each.tool} mark={<ToolMark tool={each.tool} size={16} />} label={each.label} count={each.sessions} onChoose={() => chooseTool(each.tool)} />
                ))}
              </div>
            </Menu>
          </div>
          {scanFailed && !scan?.folders.length ? (
            <div className="continue-unreadable" role="alert">
              <span className="continue-unreadable__text">
                <strong>{scanFailed}</strong>
              </span>
              <button type="button" className="kit-button kit-button--outline kit-button--xs" onClick={() => reread(true)}>
                {t('Retry')}
              </button>
            </div>
          ) : isEmpty ? (
            <p className="continue-quiet">{t('No other tool has sessions on this Mac.')}</p>
          ) : isScanning && !unreadable.length ? (
            <p className="continue-quiet" role="status">{t('Looking for sessions…')}</p>
          ) : (
            <div className="continue-columns">
              <nav className="continue-folders" aria-label={t('Folders')}>
                {isScanning ? <SkeletonRows count={6} height={36} /> : <FolderChoices folders={folders} total={scan!.folders.reduce((sum, each) => sum + each.total, 0)} chosen={folder ?? ALL} projectId={host.projectId} onChoose={chooseFolder} />}
                {scan?.state === 'scanning' && scan.folders.length ? <p className="continue-folders__more" role="status">{t('Looking for more…')}</p> : null}
              </nav>
              <section className="continue-sessions" aria-label={t('Sessions')}>
                {scanFailed ? (
                  <div className="continue-unreadable" role="alert">
                    <span className="continue-unreadable__text">{scanFailed}</span>
                    <button type="button" className="kit-button kit-button--outline kit-button--xs" onClick={() => reread(true)}>
                      {t('Retry')}
                    </button>
                  </div>
                ) : null}
                {unreadable.map(each => (
                  <div key={each.tool} className="continue-unreadable" role="alert">
                    <ToolMark tool={each.tool} size={20} />
                    <span className="continue-unreadable__text">
                      <strong>{t('{1} couldn’t be read', each.label)}</strong>
                      <span>{each.error!.reason}</span>
                    </span>
                    <button type="button" className="kit-button kit-button--outline kit-button--xs" onClick={() => reread(true)}>
                      {t('Retry')}
                    </button>
                  </div>
                ))}
                {listing.failed ? (
                  <div className="continue-unreadable" role="alert">
                    <span className="continue-unreadable__text">
                      <strong>{listing.failed}</strong>
                    </span>
                    <button type="button" className="kit-button kit-button--outline kit-button--xs" onClick={listing.retry}>
                      {t('Retry')}
                    </button>
                  </div>
                ) : null}
                {isScanning || (listing.isLoading && !listing.sessions.length) ? (
                  <SkeletonRows count={7} height={44} />
                ) : !listing.sessions.length ? listing.failed ? null : (
                  <p className="continue-quiet">{query.trim() ? t('No sessions match “{1}”.', query.trim()) : tool ? t('No {1} sessions here.', toolName(tool)) : t('No sessions here.')}</p>
                ) : (
                  <>
                    <div className="continue-sessions__head">
                      <input type="checkbox" className="kit-checkbox" aria-label={t('Choose every session listed')} checked={groupState(selection, order) === 'all'}
                        ref={box => void (box && (box.indeterminate = groupState(selection, order) === 'some'))} onChange={() => setSelection(current => groupToggled(current, order))} />
                      <span role="status">{count ? t('{1} chosen', count) : sessionCount(listing.sessions.length) + (listing.cursor ? '+' : '')}</span>
                      {/* Narrow, the folders (and their "Looking for more…") are in a menu: the list's head says it instead. */}
                      {scan?.state === 'scanning' && scan.folders.length ? <span className="continue-sessions__looking">{t('Looking for more…')}</span> : null}
                    </div>
                    <ul ref={list} className="continue-list" aria-label={t('Sessions')} onKeyDown={onListKey}>
                      {listing.sessions.map(session => (
                        <SessionRow key={session.key} session={session} isChosen={selection.ids.has(session.key)} isPreviewed={previewed === session.key} isTabStop={(previewed ?? order[0]) === session.key}
                          held={held.get(session.key) ?? 'follow'} isAllFolders={!folder} folders={folders}
                          onChoose={keys => press(session.key, keys)}
                          onPreview={event => (event.shiftKey ? press(session.key, event) : event.metaKey ? press(session.key, {}) : (setPreviewed(session.key), setPreviewOpen(true)))}
                          onHeld={next => setHeld(current => new Map(current).set(session.key, next))}
                          onOpenChat={chatId => (onClose(), host.openChat(chatId))} />
                      ))}
                    </ul>
                    {listing.cursor && !listing.failed ? (
                      <button type="button" className="kit-button kit-button--ghost kit-button--sm continue-sessions__more" disabled={listing.isLoading} aria-busy={listing.isLoading} onClick={listing.more}>
                        {listing.isLoading ? t('Loading…') : t('Show more sessions')}
                      </button>
                    ) : null}
                  </>
                )}
              </section>
              <SessionPreview api={api} session={previewSession} isListing={isScanning || listing.isLoading} onBack={() => (setPreviewOpen(false), focusRow(previewed))} />
            </div>
          )}
        </div>
      )}
    </Dialog>
  );
}

function SkeletonRows({count, height}: {count: number; height: number}) {
  return (
    <div className="continue-skeleton" aria-hidden>
      {Array.from({length: count}, (_, index) => (
        <Skeleton key={index} width={`${92 - ((index * 17) % 30)}%`} height={height} radius="var(--aux-radius-lg)" />
      ))}
    </div>
  );
}

function ChoiceItem({isChosen, mark, label, count, onChoose}: {isChosen: boolean; mark: ReactNode; label: string; count?: number; onChoose(): void}) {
  return (
    <button type="button" role="radio" aria-checked={isChosen} className="kit-menu__item" onClick={onChoose}>
      {mark}
      <span className="kit-menu__name">{label}</span>
      {count ? <span className="kit-menu__count">{count}</span> : null}
      {isChosen ? <Check className="kit-menu__check" size={16} strokeWidth={1.75} aria-hidden /> : null}
    </button>
  );
}

function ModeItem({isChosen, label, hint, shortcutKey, onChoose}: {isChosen: boolean; label: string; hint: string; shortcutKey?: string; onChoose(): void}) {
  return (
    <button type="button" role="radio" aria-checked={isChosen} className="kit-menu__item" {...menuShortcutAttrs(shortcutKey)} onClick={onChoose}>
      <span>
        {label}
        <span className="kit-menu__hint">{hint}</span>
      </span>
      {isChosen ? <Check className="kit-menu__check" size={16} strokeWidth={1.75} aria-hidden /> : null}
      <MenuShortcut shortcutKey={shortcutKey} />
    </button>
  );
}

/** "~/Code/timetable": a folder's path with the home folder as ~. */
const shortPath = (path: string) => path.replace(/^\/Users\/[^/]+/, '~');

/** The folders: every folder, the Project's, then the rest by when they were last used. In a menu on a narrow sheet. */
function FolderChoices({folders, total, chosen, projectId, isMenu = false, onChoose}: {folders: readonly Folder[]; total: number; chosen: string; projectId?: string | null | undefined; isMenu?: boolean; onChoose(key: string): void}) {
  const own = folders.filter(folder => projectId && folder.projectId === projectId);
  const rest = folders.filter(folder => !own.includes(folder));
  const row = (folder: Folder | undefined) => {
    const isChosen = chosen === (folder?.key ?? ALL);
    const worktrees = folder?.worktrees.length ?? 0;
    return (
      <button key={folder?.key ?? ALL} type="button" role={isMenu ? 'radio' : undefined} aria-checked={isMenu ? isChosen : undefined} aria-current={!isMenu && isChosen ? 'true' : undefined}
        className={isMenu ? 'kit-menu__item kit-menu__item--two-line continue-folder' : 'continue-folder'} title={folder?.path} onClick={() => onChoose(folder?.key ?? ALL)}>
        {folder ? <FolderTree size={16} strokeWidth={1.75} aria-hidden /> : <Layers size={16} strokeWidth={1.75} aria-hidden />}
        <span className="continue-folder__text">
          <span className="continue-folder__name">{folder?.name ?? t('All folders')}</span>
          {folder ? <span className="continue-folder__path" dir="ltr">{worktrees ? t('{1} · {2} worktrees', shortPath(folder.path), worktrees) : shortPath(folder.path)}</span> : null}
        </span>
        <span className="continue-folder__end">
          {folder ? <ToolMarks tools={folderTools(folder)} size={14} /> : null}
          <span className="continue-folder__count" aria-label={sessionCount(folder?.total ?? total)}>{folder?.total ?? total}</span>
        </span>
      </button>
    );
  };
  return (
    <>
      {row(undefined)}
      {own.length ? <p className="continue-folders__label">{t('This Project')}</p> : null}
      {own.map(row)}
      {rest.length ? <p className="continue-folders__label">{own.length ? t('Other folders') : t('Folders')}</p> : null}
      {rest.map(row)}
    </>
  );
}

function SessionRow({session, isChosen, isPreviewed, isTabStop, held, isAllFolders, folders, onChoose, onPreview, onHeld, onOpenChat}: {
  session: NativeSession; isChosen: boolean; isPreviewed: boolean; isTabStop: boolean; held: 'follow' | 'copy'; isAllFolders: boolean; folders: readonly Folder[];
  onChoose(keys: {shiftKey?: boolean; metaKey?: boolean}): void; onPreview(event: MouseEvent): void; onHeld(next: 'follow' | 'copy'): void; onOpenChat(chatId: string): void;
}) {
  const title = sessionTitle(session);
  const folderName = isAllFolders ? folders.find(folder => folder.key === session.folderKey)?.name : undefined;
  const details = [folderName, ...sessionDetails(session, Date.now()), session.via ? t('via {1}', toolName(session.via)) : undefined].filter(Boolean).join(' · ');
  const state = stateLabel(session);
  return (
    <li className="continue-row" data-key={session.key} data-chosen={isChosen || undefined} data-previewed={isPreviewed || undefined}>
      <input type="checkbox" className="kit-checkbox" tabIndex={-1} aria-label={t('Choose {1}', title)} checked={isChosen} onChange={event => onChoose(event.nativeEvent as unknown as {shiftKey: boolean; metaKey: boolean})} />
      <button type="button" className="continue-row__main" tabIndex={isTabStop ? 0 : -1} aria-current={isPreviewed ? 'true' : undefined} aria-pressed={isChosen} onClick={onPreview}>
        <ToolMark tool={session.tool} size={20} />
        <span className="continue-row__text">
          <span className="continue-row__title" dir="auto" title={title}>{title}</span>
          <span className="continue-row__details">{details}</span>
        </span>
      </button>
      {state ? (
        <span className="continue-row__end">
          {session.state === 'inAux' && session.chatId ? (
            <button type="button" className="kit-button kit-button--ghost kit-button--xs continue-row__state" title={t('Open the chat')} onClick={() => onOpenChat(session.chatId!)}>
              {state}
              <ArrowUpRight size={14} strokeWidth={1.75} aria-hidden />
            </button>
          ) : isHeldElsewhere(session) ? (
            <Menu label={held === 'copy' ? t('{1} · Copy', state) : state} icon={session.state === 'running' ? Radio : AppWindow} iconSize={14} width={272} triggerClassName="kit-button kit-button--ghost kit-button--xs composer-trigger continue-row__state" title={t('{1}: Follow or Copy', state)}>
              <div className="kit-menu__label">{t('While {1} has it open', session.holder || toolName(session.tool))}</div>
              <div role="radiogroup" aria-label={t('While {1} has it open', session.holder || toolName(session.tool))}>
                <ModeItem isChosen={held === 'follow'} label={t('Follow')} hint={t('Aux shows it live and takes over when {1} lets go.', session.holder || toolName(session.tool))} shortcutKey="f" onChoose={() => onHeld('follow')} />
                <ModeItem isChosen={held === 'copy'} label={t('Copy')} hint={t('A copy to go on with now. {1} keeps the original.', session.holder || toolName(session.tool))} shortcutKey="c" onChoose={() => onHeld('copy')} />
              </div>
            </Menu>
          ) : (
            <span className="continue-row__state">{state}</span>
          )}
        </span>
      ) : null}
    </li>
  );
}

function SessionPreview({api, session, isListing, onBack}: {api: NativeSessions; session: NativeSession | undefined; isListing: boolean; onBack(): void}) {
  const {preview, loadEarlier, retry} = usePreview(api, session?.key);
  const rows = useMemo(() => buildRows(preview?.messages ?? [], {isStreaming: false, isLatest: true}), [preview?.messages]);
  if (!session) return isListing ? <aside className="continue-preview" aria-label={t('Preview')}><SkeletonRows count={4} height={64} /></aside> : null;
  const title = sessionTitle(session);
  const where = [toolName(session.tool), session.branch, shortPath(session.cwd)].filter(Boolean).join(' · ');
  const when = [t('Started {1}', shortDate(session.created)), turnCount(session.turns), session.model, session.login ? t('{1} login', session.login) : undefined].filter(Boolean).join(' · ');
  return (
    <aside className="continue-preview" aria-label={t('Preview of {1}', title)}>
      <header className="continue-preview__head">
        <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm continue-preview__back" aria-label={t('Back to sessions')} title={t('Back to sessions')} onClick={onBack}>
          <ArrowLeft size={16} strokeWidth={1.75} aria-hidden />
        </button>
        <span className="continue-preview__text">
          <span className="continue-preview__title" dir="auto" title={title}>{title}</span>
          <span className="continue-preview__line">
            <ToolMark tool={session.tool} size={14} />
            <span dir="auto">{where}</span>
          </span>
          <span className="continue-preview__line">{when}</span>
        </span>
      </header>
      <div className="continue-preview__body">
        {!preview || (preview.isLoading && !preview.messages.length) ? (
          <SkeletonRows count={4} height={56} />
        ) : preview.failed && !preview.messages.length ? (
          <div className="continue-unreadable" role="alert">
            <span className="continue-unreadable__text">{preview.failed}</span>
            <button type="button" className="kit-button kit-button--outline kit-button--xs" onClick={retry}>{t('Retry')}</button>
          </div>
        ) : !rows.length ? (
          <p className="continue-quiet">{t('Nothing was said in this session yet.')}</p>
        ) : (
          <Conversation key={session.key} rows={rows} isStreaming={false} initialViewport={520}
            history={{hasOlder: !!preview.cursor, loading: preview.isLoading, ...(preview.failed ? {error: preview.failed} : {})}} loadEarlier={loadEarlier} />
        )}
      </div>
    </aside>
  );
}

// ---- Setup (1.6)

const SETUP_GROUPS: {key: keyof SetupScan; title: string}[] = [
  {key: 'mcpServers', title: t('MCP servers')},
  {key: 'logins', title: t('Logins')},
  {key: 't3Projects', title: t('T3 Code projects')},
  {key: 'providerKeys', title: t('Provider keys')},
];

/** The Setup tab's reading and choosing: its list draws in the sheet's body, its button in the sheet's footer. */
function useSetup(api: NativeSessions, host: SheetHost, isShown: boolean) {
  const [setup, setSetup] = useState<SetupScan | 'failed'>();
  const [chosen, setChosen] = useState<Selection>(NOTHING);
  const [isBusy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const read = () => api.setup().then(setSetup, () => setSetup('failed'));
  // Read the first time the tab is shown.
  useEffect(() => void (isShown && setup === undefined ? read() : undefined), [isShown]);
  const bring = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const result = await api.importSetup([...chosen.ids]);
      const brought = result.imported.length;
      if (brought) host.toaster.show({kind: 'success', title: brought === 1 ? t('Brought over 1 item') : t('Brought over {1} items', brought)});
      if (result.failed.length) setError(plainMessage(new Error(result.failed[0]!.reason), t('Some items couldn’t be brought over.')));
      setChosen(current => ({...current, ids: new Set(result.failed.map(each => each.id).filter(id => current.ids.has(id)))}));
      await read();
    } catch (failure) {
      setError(plainMessage(failure, t('Aux couldn’t bring these over.')));
    }
    setBusy(false);
  };
  return {setup, chosen, setChosen, isBusy, error, bring, retry: () => (setSetup(undefined), void read())};
}

function SetupPanel({state: {setup, chosen, setChosen, retry}}: {state: ReturnType<typeof useSetup>}) {
  const groups = setup && setup !== 'failed' ? SETUP_GROUPS.map(group => ({...group, items: setup[group.key]})).filter(group => group.items.length) : [];
  return (
    <div className="continue-sheet__body continue-setup" id="continue-panel-setup" role="tabpanel" aria-labelledby="continue-tab-setup">
      <p className="continue-setup__lead">{t('The MCP servers, logins, projects and keys your other tools use. Choose what Aux should have too.')}</p>
      <div className="continue-setup__groups">
        {setup === undefined ? (
          <SkeletonRows count={6} height={44} />
        ) : setup === 'failed' ? (
          <div className="continue-unreadable" role="alert">
            <span className="continue-unreadable__text">
              <strong>{t('Aux couldn’t read your other tools’ setup.')}</strong>
            </span>
            <button type="button" className="kit-button kit-button--outline kit-button--xs" onClick={retry}>
              {t('Retry')}
            </button>
          </div>
        ) : !groups.length ? (
          <p className="continue-quiet">{t('Your other tools have no setup Aux doesn’t have.')}</p>
        ) : (
          groups.map(group => {
            const open = group.items.filter(item => !item.already).map(item => item.id);
            const state = groupState(chosen, open);
            return (
              <section key={group.key} className="continue-setup__group" aria-labelledby={`continue-setup-${group.key}`}>
                <div className="continue-setup__heading">
                  {open.length ? (
                    <input type="checkbox" className="kit-checkbox" aria-label={t('Choose every one of {1}', group.title)} checked={state === 'all'} ref={box => void (box && (box.indeterminate = state === 'some'))} onChange={() => setChosen(current => groupToggled(current, open))} />
                  ) : null}
                  <h3 id={`continue-setup-${group.key}`}>{group.title}</h3>
                </div>
                <ul className="continue-setup__list">
                  {group.items.map(item => (
                    <SetupRow key={item.id} item={item} hasDetail={group.key !== 'providerKeys'} isChosen={chosen.ids.has(item.id)} onChoose={() => setChosen(current => toggled(current, item.id))} />
                  ))}
                </ul>
              </section>
            );
          })
        )}
      </div>
    </div>
  );
}

/** A row of the Setup tab. Its detail is a command, address or folder, set in mono; a key's says only what the row's name and
 * "From …" already do, so it shows none. */
function SetupRow({item, hasDetail, isChosen, onChoose}: {item: SetupItem; hasDetail: boolean; isChosen: boolean; onChoose(): void}) {
  return (
    <li className="continue-setup__row">
      <label className="continue-setup__item" data-already={item.already || undefined}>
        {item.already ? <Check className="continue-setup__already" size={16} strokeWidth={1.75} aria-hidden /> : <input type="checkbox" className="kit-checkbox" checked={isChosen} onChange={onChoose} />}
        <ToolMark tool={item.tool} size={20} />
        <span className="continue-setup__text">
          <span className="continue-setup__label" dir="auto">{item.label}</span>
          {hasDetail && item.detail ? <span className="continue-setup__detail" dir="ltr">{item.detail}</span> : null}
        </span>
        <span className="continue-setup__from">{item.already ? t('In Aux') : t('From {1}', toolName(item.tool))}</span>
      </label>
    </li>
  );
}

export default ContinueSheet;
