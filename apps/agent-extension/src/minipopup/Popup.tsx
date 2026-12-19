import {ChevronLeft, PictureInPicture2, Search, SquarePen, X} from 'lucide-react';
import {useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode} from 'react';
import type {MenuItem} from '../chat/composer/menus.ts';
import type {Chat} from '../chat/session/store.ts';
import {slice, type Slice} from '../platform/slice.ts';
import type {SubagentSource} from '../chat/view/SubagentRows.tsx';
import {hasMenuWindow, type MenuWindows} from './MenuWindow.tsx';
import {BLUR_WAIT_MS, CHAT_OPEN, LAUNCHER_WIDTH, heightFor, hidesOnBlur, isNewSessionKey, WIDTH} from './popup.ts';
import {t} from '../strings/t.ts';
import {noModelPointer} from '../chat/composer/no-model.ts';
import type {Content} from '../chat/messages.ts';
import {daySeparator} from '../chat/view/day-separator.ts';
import {screenApi, screenAttachments, type ScreenSelection} from '../platform/screen-selection.ts';
import {ScreenQuestion} from './ScreenQuestion.tsx';
import {Launcher} from './Launcher.tsx';
import type {LauncherHost} from './launcher.ts';
import type {MentionList} from '../chat/composer/mentions.ts';
import {VisualChatContext} from '../chat/visual/context.ts';
const Spinner = () => <span className="kit-spinner" aria-hidden />;
import {Keycaps} from '../kit/Keycaps.tsx';
import {chordKeys} from '../kit/shortcut.ts';
import {useTooltip} from '../kit/Tooltip.tsx';
import {isElementRtl} from '../strings/dir.ts';
import '../chat/view/turn.css';
import './question-transition.css';

const ignoreSize = () => {};
const loadComposer = () => import('./PopupComposer.tsx');
const loadTranscript = () => import('./PopupTranscript.tsx');
function chunkResource<T>(load: () => Promise<{default: T}>) {
  const state = slice<'idle' | 'loading' | 'failed' | T>('idle');
  function start() {
    if (state.get() !== 'idle' && state.get() !== 'failed') return;
    state.set('loading');
    void load().then(module => state.set(module.default), () => state.set('failed'));
  }
  return {start, get: state.get, subscribe: state.subscribe};
}
/** Shared lazy chunks never own the selected chat. Retrying their load only refreshes the presentation. */
export const composerResource = (load = loadComposer) => chunkResource(load);
export const transcriptResource = (load = loadTranscript) => chunkResource(load);
const sharedComposer = composerResource();
const sharedTranscript = transcriptResource();

const SCREEN_SELECTION_UNAVAILABLE = 'Screen selection is unavailable here';
const isScreenSelectionUnavailable = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)) === SCREEN_SELECTION_UNAVAILABLE;

const NOOP_SUBSCRIBE = () => () => {};
const RETURN_UNDEFINED = () => undefined;
const RETURN_FALSE = () => false;
const plainTextOf = (content: Content): string =>
  typeof content === 'string' ? content : content.map(block => (block.type === 'text' ? block.text : '')).join('');

export type PopupHost = {
  preloadChat?(): void;
  ensureChat?(): Promise<Chat>;
  launcher?: LauncherHost & {question(text: string): () => Promise<void>};
  /** What is typed in the launcher, where the host keeps it across hides and redraws; else it lives with the card. */
  launcherText?: Slice<string> & {set(text: string): void};
  finishLauncher?(restoreFocus:boolean):Promise<void>;
  /** chrome.auxMiniPopup.setSize and hide. */
  setSize(width: number, height: number, layout?: 'launcher' | 'selection'): void;
  hide(): void;
  newSession(): void;
  previousDraft?(): void;
  /** Opens the chat's full page in the browser. */
  openInBrowser(chatId: string): void;
  /** Menu windows, where the host has them; without them a menu draws inside the popup. */
  menuWindows?: MenuWindows;
  /** chrome.auxAccount.getProfiles and chrome.auxMiniPopup.switchProfile: the browser's sign-ins. */
  profiles?: {list(): Promise<Profile[]>; switchTo(profileIndex: number): Promise<unknown>};
  toast?(message: string): void;
  /** The browser's folder picker, through the bridge. */
  pickFolder?(): Promise<{status?: string; path?: string}>;
  /** The account's Projects that are not archived (`projects.list`). */
  listProjects?(): Promise<{id: string; name: string}[]>;
  /** Opens another chat in the popup: a sub-agent's parent. */
  openChat?(chatId: string): void;
  subagents?: SubagentSource;
  /** Settings › Models for the error box's Reconnect and Open Models, when the account is known (9.5b). */
  models?: {href: string; open(): void};
};
export type Profile = {profileIndex: number; name: string; isCurrent: boolean; isLocked: boolean};

export type PopupProps = {composer?: ReturnType<typeof composerResource>; transcript?: ReturnType<typeof transcriptResource>; chat?: Chat | undefined; host: PopupHost; placeholder: string; mentionable?: readonly MenuItem[]; mentions?: () => Promise<MentionList>};

// Keep the date and question on the transcript's own grid while the session is being created.
function QuestionPreview({text, at, children}: {text: string; at: number; children?: ReactNode}) {
  return <div className="chat-column"><div className="chat-turn">
    <div className="chat-day" role="separator">{daySeparator(at, undefined, Date.now())}</div>
    <div className="chat-user"><p className="chat-user__bubble"><span>{text}</span></p></div>
    {children ?? <div className="chat-notice" role="status" aria-label={t('Loading…')}><Spinner /></div>}
  </div></div>;
}

/** New session, its tooltip naming it with its keys (⌘N, `isNewSessionKey`). */
function NewSessionButton({isDisabled, onPress}: {isDisabled: boolean; onPress(): void}) {
  const tooltip = useTooltip(<>{t('New session')}<Keycaps keys={chordKeys('Command+N')} hasTip={false} /></>);
  return (
    <>
      <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm kit-button--pill" aria-label={t('New session')} disabled={isDisabled} onClick={onPress} {...tooltip.trigger}>
        <SquarePen size={16} strokeWidth={1.75} aria-hidden />
      </button>
      {tooltip.tip}
    </>
  );
}

export function MiniPopup({chat, host, placeholder, mentionable, mentions, composer = sharedComposer, transcript = sharedTranscript}: PopupProps) {
  const PopupComposer = useSyncExternalStore(composer.subscribe, composer.get);
  const PopupTranscript = useSyncExternalStore(transcript.subscribe, transcript.get);
  const fetchChatParts = useCallback(() => {
    host.preloadChat?.();
    composer.start();
    transcript.start();
  }, [host, composer, transcript]);
  const session = useSyncExternalStore(chat?.session.subscribe ?? NOOP_SUBSCRIBE, chat ? chat.session.get : RETURN_UNDEFINED);
  const hasAttachments = useSyncExternalStore(chat?.composer.subscribe ?? NOOP_SUBSCRIBE, chat ? () => chat.composer.get().attachments.length > 0 || chat.composer.get().reading > 0 : RETURN_FALSE);
  const isSending = useSyncExternalStore(chat?.composer.subscribe ?? NOOP_SUBSCRIBE, chat ? () => chat.composer.get().sender.phase !== 'idle' : RETURN_FALSE);
  const hasChat = session !== undefined;
  const hasText = useSyncExternalStore(chat?.composer.subscribe ?? NOOP_SUBSCRIBE, chat ? () => !!chat.composer.get().input.text : RETURN_FALSE);
  const hasDraft = hasChat || hasAttachments || hasText;
  const [mode, setMode] = useState<'launcher'|'chat'>();
  const [ownText] = useState(() => slice(''));
  const text = host.launcherText ?? ownText;
  const launcherQuery = useSyncExternalStore(text.subscribe, text.get);
  const setLauncherQuery = text.set;
  const dismiss = useCallback(async (restoreFocus: boolean) => {
    if (host.finishLauncher) await host.finishLauncher(restoreFocus);
    else host.hide();
  }, [host]);
  const card = useRef<HTMLDivElement>(null);
  const [origin, setOrigin] = useState<{x: number; rtl: boolean; centerY: number; fontSize: number; height: number; singleLine: boolean}>();
  const [question, setQuestion] = useState<{text: string; at: number; source: Chat | undefined; send(): Promise<void>; error?: string}>();
  const [launcherChat, setLauncherChat] = useState(false);
  useLayoutEffect(() => {
    if (!question || origin || question.source === chat) return;
    setLauncherChat(true);
    setQuestion(undefined);
    setLauncherQuery('');
  }, [chat, question, origin]);
  const pending = question && (question.source === chat || origin) ? question : undefined;
  const sendingQuestion = useRef<symbol | undefined>(undefined);
  async function submitQuestion(item: {text: string; at: number; source: Chat | undefined; send(): Promise<void>}) {
    if (sendingQuestion.current) return;
    const attempt = sendingQuestion.current = Symbol();
    const field = card.current?.querySelector<HTMLInputElement>('.mini-launcher input');
    const capturedOrigin = !pending && field && field.clientWidth > 0 && typeof field.animate === 'function' && !window.matchMedia('(prefers-reduced-motion: reduce)').matches
      ? (() => {
          const rect = field.getBoundingClientRect();
          const rtl = isElementRtl(field);
          return {x: rtl ? rect.right : rect.left, rtl, centerY: rect.top + rect.height / 2, fontSize: parseFloat(getComputedStyle(field).fontSize), height: card.current!.clientHeight, singleLine: field.scrollWidth <= field.clientWidth + 1};
        })()
      : undefined;
    if (capturedOrigin) setOrigin(capturedOrigin);
    setMode('chat');
    setQuestion({...item, error: undefined});
    try {
      fetchChatParts();
      await item.send();
    } catch (error) {
      if (attempt !== sendingQuestion.current) return;
      setQuestion(current => current && current.source === item.source && current.send === item.send
        ? {...current, error: error instanceof Error ? error.message : t('Could not start the chat.')}
        : current);
    } finally {
      if (attempt === sendingQuestion.current) sendingQuestion.current = undefined;
    }
  }
  const leaveQuestion = () => {
    setOrigin(undefined);
    setQuestion(undefined);
    setMode('launcher');
  };
  const [screen, setScreen] = useState<{id: string; files?: ReturnType<typeof screenAttachments>}>();
  const showLauncher = !screen && !!host.launcher && !pending && (mode === 'launcher' || (!mode && !hasDraft));
  function compose(text: string, files: File[] = [], notice = '') {
    fetchChatParts();
    setMode('chat');
    setLauncherQuery('');
    const apply = async (target: Chat) => {
      if (text) target.addDraft(text);
      if (notice) target.notify(notice);
      if (files.length) {
        const {attachedFiles} = await import('../chat/composer/attachments.ts');
        const result = await target.whileReading(attachedFiles(files));
        if (result.notice) target.notify(result.notice);
      }
    };
    if (chat) void apply(chat).catch(error => chat.notify(error instanceof Error ? error.message : String(error)));
    else void host.ensureChat?.().then(target => apply(target).catch(error => target.notify(error instanceof Error ? error.message : String(error))));
  }
  const filePickerOpen = useRef(false);
  const trackFilePicker = useCallback((isOpen: boolean) => void (filePickerOpen.current = isOpen), []);
  const folderPickerOpen = useRef(false);
  const chatRef = useRef(chat);
  chatRef.current = chat;
  // A focus read can consume the selection before a change notification.
  // Only a newer nonempty result can supersede those pixels.
  const screenRead = useRef(0);
  const appliedRead = useRef(0);
  const [confirmed] = useState(() => new WeakSet<object>());
  const screenError = useCallback((error: unknown) => {
    setScreen(undefined);
    fetchChatParts();
    setMode('chat');
    const message = error instanceof Error ? error.message : String(error);
    if (chatRef.current) chatRef.current.notify(message);
    else void host.ensureChat?.().then(target => target.notify(message));
  }, [host, fetchChatParts]);
  const screenPicked = useCallback((result?: ScreenSelection) => {
    if (!result) return;
    const {id, regions} = result;
    fetchChatParts();
    // Resolve the document while the capture is fresh, before the user starts asking about it.
    setScreen(regions.length ? {id, files: screenAttachments(result)} : {id});
  }, [fetchChatParts]);
  useEffect(() => {
    const api = screenApi();
    if (!api?.takeScreenSelection) return;
    let live = true;
    const take = () => {
      const read = ++screenRead.current;
      if (document.hidden) {
        appliedRead.current = read;
        setScreen(undefined);
        return;
      }
      void api.takeScreenSelection!().then(value => {
        if (!live || !value || read <= appliedRead.current) return;
        appliedRead.current = read;
        screenPicked(value);
      }, error => {
        // Passive focus reads can race a successful capture. They cannot
        // consume it, clear it or wake the launcher.
        if (!live || read !== screenRead.current || read <= appliedRead.current || isScreenSelectionUnavailable(error)) return;
        appliedRead.current = read;
        screenError(error);
      });
    };
    api.onScreenSelectionChanged?.addListener(take);
    take();
    window.addEventListener('focus', take);
    document.addEventListener('visibilitychange', take);
    return () => {
      live = false;
      api.onScreenSelectionChanged?.removeListener(take);
      window.removeEventListener('focus', take);
      document.removeEventListener('visibilitychange', take);
    };
  }, [screenPicked, screenError]);
  const finishScreen = useCallback(() => {
    appliedRead.current = screenRead.current;
    setScreen(undefined);
    void screenApi()?.finishScreenSelection?.().catch(screenError);
  }, [screenError]);
  async function selectScreen() {
    filePickerOpen.current = true;
    try { await screenApi()?.captureScreen?.({compact: true}); }
    catch (error) { screenError(error); }
    finally { filePickerOpen.current = false; }
  }
  async function confirmScreen(value: string, action: 'expand' | 'send') {
    if (!screen?.files || confirmed.has(screen)) return;
    confirmed.add(screen);
    finishScreen();
    setMode('chat');
    fetchChatParts();
    try {
      const target = chat ?? (await host.ensureChat?.());
      if (!target) return;
      const draft = target.composer.get();
      const hasEarlierDraft = !!(draft.input.text || draft.attachments.length || draft.reading);
      if (value) target.addDraft(value);
      setLauncherQuery('');
      const files = await screen.files;
      await Promise.all(files.map(file => target.attach(file)));
      // An older draft is never sent by a new question. Show the combined draft for editing.
      if (action === 'send' && !hasEarlierDraft && target.composer.get().input.text === value &&
        !target.composer.get().reading && target.composer.get().attachments.length === files.length &&
        files.every(file => target.composer.get().attachments.some(item => item.id === file.id))) await target.send(false);
    } catch (error) { screenError(error); }
  }
  const [asked, setAsked] = useState<number>();

  // The height follows the input in a new chat; an open chat is one size. The rich editor takes the plain field's place
  // after the first draw, so the field watched is whichever the composer holds now.
  useEffect(() => {
    if (screen || showLauncher || pending || hasChat) return;
    const root = card.current;
    const measure = () => {
      const field = root?.querySelector<HTMLElement>('.composer-field');
      const style = field ? getComputedStyle(field) : undefined;
      const oneLine = style ? parseFloat(style.lineHeight) + parseFloat(style.paddingTop) + parseFloat(style.paddingBottom) : 0;
      const next = heightFor({hasChat, hasAttachments, inputHeight: field?.scrollHeight ?? 0, oneLineHeight: oneLine || (field?.scrollHeight ?? 0)});
      // The standard draft height already includes its field and controls.
      // Notices between them can wrap, especially when no model is connected.
      const notices = root?.querySelectorAll<HTMLElement>('.composer-notice') ?? [];
      let height = next;
      for (const notice of notices) {
        height += notice.offsetHeight + (parseFloat(getComputedStyle(notice).marginTop) || 0);
      }
      setAsked(Math.ceil(height));
    };
    measure();
    if (!root || hasChat || typeof ResizeObserver === 'undefined' || typeof MutationObserver === 'undefined') return;
    const resize = new ResizeObserver(measure);
    let watched: HTMLElement | null = null;
    const watch = () => {
      const field = root.querySelector<HTMLElement>('.composer-field');
      if (field !== watched) {
        watched?.removeEventListener('input', measure);
        watched = field;
        field?.addEventListener('input', measure);
      }
      resize.disconnect();
      if (field) resize.observe(field);
      root.querySelectorAll('.composer-notice').forEach(notice => resize.observe(notice));
      measure();
    };
    watch();
    const swaps = new MutationObserver(watch);
    swaps.observe(root, {childList: true, subtree: true});
    return () => (swaps.disconnect(), resize.disconnect(), watched?.removeEventListener('input', measure));
  }, [hasChat, hasAttachments, showLauncher, pending, screen]);
  const height = hasChat || pending ? CHAT_OPEN : asked;
  const wide = !!question || launcherChat;
  const width = wide ? LAUNCHER_WIDTH : WIDTH;
  useLayoutEffect(() => {
    if (screen) host.setSize(360, 54, 'selection');
    else if (!showLauncher && height !== undefined) host.setSize(width, height);
  }, [height, width, showLauncher, host, screen]);

  // The same widget expands below the field. Move its text into the first turn while
  // the still-mounted results fade, keeping the question visible even on a fast reply.
  useLayoutEffect(() => {
    if (!origin) return;
    const root = card.current!;
    const bubble = root.querySelector<HTMLElement>('.mini-popup__question .chat-user__bubble');
    const text = bubble?.firstElementChild?.getClientRects()[0];
    if (!bubble || !text) return setOrigin(undefined);
    const rect = bubble.getBoundingClientRect();
    const scale = origin.fontSize / parseFloat(getComputedStyle(bubble).fontSize);
    const dx = origin.x - rect.left - ((origin.rtl ? text.right : text.left) - rect.left) * scale;
    const dy = origin.centerY - rect.top - (text.top - rect.top + text.height / 2) * scale;
    const transform = `translate(${dx}px, ${dy}px) scale(${scale})`;
    const lines = Math.max(0, rect.bottom - text.bottom);
    const start = origin.singleLine
      ? {transform, backgroundColor: 'transparent', clipPath: `inset(0 0 ${lines}px 0)`}
      : {opacity: 0, transform: 'translateY(-8px)'};
    const motion = bubble.animate([start, {opacity: 1, transform: 'none', backgroundColor: getComputedStyle(bubble).backgroundColor, clipPath: 'inset(0)'}],
      {duration: 215, easing: 'cubic-bezier(.2,.75,.24,1)'});
    let active = true;
    const finish = () => { if (active) setOrigin(undefined); };
    void motion.finished.then(finish, finish);
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onVisibility = () => { if (document.hidden) finish(); };
    reduce.addEventListener('change', finish);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      active = false;
      motion.cancel();
      reduce.removeEventListener('change', finish);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [origin]);

  useEffect(() => {
    if (!showLauncher && !pending && !chat) void host.ensureChat?.();
  }, [showLauncher, pending, chat, host]);

  useEffect(() => {
    if (!showLauncher || launcherQuery !== '' || hasDraft) fetchChatParts();
  }, [showLauncher, launcherQuery, hasDraft, fetchChatParts]);

  useEffect(() => {
    const onFocus = () => (document.activeElement === document.body || document.activeElement === null ? card.current?.querySelector<HTMLElement>('[data-chat-input-form] :is([contenteditable="true"], textarea)')?.focus() : undefined);
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);

  // Escape hides the popup unless something inside took it (an open list, a question card): those stop it going further.
  // Not defaultPrevented: the rich field's editor prevents Escape's default for its own reasons, so that alone hid nothing.
  // ⌘N is a new session in an open chat.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (screen) {
        if (event.key === 'Escape' && !event.isComposing) {
          finishScreen();
          host.hide();
        }
        return;
      }
      if (isNewSessionKey(event, hasChat && !pending)) return event.preventDefault(), event.stopPropagation(), host.newSession();
      if (event.key === 'Escape' && !event.isComposing) {
        if (pending) {
          if (pending.error) leaveQuestion();
          else host.hide();
        } else if (host.launcher && !showLauncher) setMode('launcher');
        else void dismiss(true).catch(error => console.warn('Mini could not hide:', error));
      }
    };
    // New session is taken before the page sees it; Escape after everything inside had its turn.
    const early = (event: KeyboardEvent) => (isNewSessionKey(event, hasChat) ? onKey(event) : undefined);
    const late = (event: KeyboardEvent) => (event.key === 'Escape' ? onKey(event) : undefined);
    window.addEventListener('keydown', early, true);
    window.addEventListener('keydown', late);
    return () => (window.removeEventListener('keydown', early, true), window.removeEventListener('keydown', late));
  }, [hasChat, host, showLauncher, dismiss, pending, screen, finishScreen]);

  // A new chat hides when focus leaves it, a moment later, unless the focus went to one of its own windows.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onBlur = () => {
      clearTimeout(timer);
      if (screen || filePickerOpen.current || folderPickerOpen.current) return;
      timer = setTimeout(() => {
        if (!hidesOnBlur({hasChat: (hasChat || !!pending) && !showLauncher, isInputEnabled: !isSending, hasMenuWindow: hasMenuWindow(), isPickerOpen: filePickerOpen.current || folderPickerOpen.current}) || document.hasFocus()) return;
        void dismiss(false).catch(error => console.warn('Mini could not hide after losing focus:', error));
      }, BLUR_WAIT_MS);
    };
    const onFocus = () => clearTimeout(timer);
    window.addEventListener('blur', onBlur);
    window.addEventListener('focus', onFocus);
    return () => (clearTimeout(timer), window.removeEventListener('blur', onBlur), window.removeEventListener('focus', onFocus));
  }, [hasChat, isSending, dismiss, showLauncher, pending, screen]);

  const pickFolder = host.pickFolder && (async () => {
    folderPickerOpen.current = true;
    try {
      return await host.pickFolder!();
    } finally {
      folderPickerOpen.current = false;
    }
  });
  if (screen) return <div className="mini-popup" data-state="selection">
    <ScreenQuestion key={screen.id} ready={!!screen.files} text={launcherQuery} onConfirm={(text, action) => void confirmScreen(text, action)} onFailure={error => {finishScreen(); screenError(error);}}/>
  </div>;
  const searchButton = host.launcher && <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm kit-button--pill"
    aria-label={t('Search or ask Aux')} title={t('Search or ask Aux')} onClick={()=>setMode('launcher')}><Search size={wide ? 18 : 16} aria-hidden/></button>;
  const composerEl = chat && typeof PopupComposer === 'function' ? (
    <PopupComposer {...{chat, host, placeholder, hasChat, searchButton, trackFilePicker}} {...(mentionable ? {mentionable} : {})} {...(mentions ? {mentions} : {})} {...(pickFolder ? {pickFolder} : {})} />
  ) : PopupComposer === 'failed' ? (
    <div className="chat-error-item" role="alert">
      <div className="chat-error" data-tone="muted">{t('Something went wrong')}</div>
      <div className="chat-error__buttons">
        <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={composer.start}>{t('Retry')}</button>
      </div>
    </div>
  ) : (
    <div className="mini-popup__transcript-loading" role="status" aria-label={t('Loading…')}><Spinner /></div>
  );
  const first = chat?.transcript.get().stream.messages[0];
  const loadError = PopupTranscript === 'failed' && <div className="chat-error-item" role="alert">
    <div className="chat-error" data-tone="muted">{t('Something went wrong')}</div>
    <div className="chat-error__buttons">
      <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={transcript.start}>{t('Retry')}</button>
    </div>
  </div>;
  const launcher = host.launcher;
  const ready = !pending || pending.source !== chat ? session : undefined;
  // While a question makes its chat, the header already reads as that chat's will: the question, and its buttons in place.
  const title = ready?.title || pending?.text || t('New Session');
  const goBack = ready && (host.previousDraft ? {label: t('Return to chat'), run: host.previousDraft}
    : ready.parentId && host.openChat ? {label: t('Back to parent chat'), run: () => host.openChat!(ready.parentId!)} : undefined);
  const backButton = goBack && <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm kit-button--pill"
    aria-label={goBack.label} onClick={goBack.run}><ChevronLeft size={16} aria-hidden /></button>;
  return (
    <div ref={card} className="mini-popup" data-state={showLauncher ? 'launcher' : hasChat || pending ? 'chat' : 'new'}
      data-launcher-chat={wide && !showLauncher ? '' : undefined} data-handoff={origin ? (origin.singleLine ? 'text' : 'wrap') : undefined} data-chat-drop-zone={!showLauncher && !pending ? '' : undefined}>
      {launcher && (showLauncher || origin) && <div className="mini-popup__launcher-layer" inert={!!origin} aria-hidden={origin ? true : undefined}
        style={origin ? {height: origin.height} : undefined}>
        <Launcher host={launcher} selectScreen={screenApi()?.captureScreen ? () => void selectScreen() : undefined} setSize={origin ? ignoreSize : host.setSize} finish={dismiss} query={launcherQuery} setQuery={setLauncherQuery}
          ask={text => void submitQuestion({text, at: Date.now(), source: chat, send: launcher.question(text)})} compose={compose} resume={() => {fetchChatParts(); setMode('chat');}} hasDraft={hasDraft}/>
      </div>}
      {!showLauncher && (pending || ready ? <>
        <header className="mini-popup__header">
          {pending ? <span className="mini-popup__search-anchor"><Search size={18} aria-hidden /></span> : searchButton}
          {!wide && backButton}
          <h1 key={title}>{title}</h1>
          {wide && backButton}
          {(ready || pending) && <>
            <NewSessionButton isDisabled={!ready} onPress={host.newSession} />
            <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm kit-button--pill" aria-label={t('Open in browser')} title={t('Open in browser')} disabled={!ready} onClick={() => (ready ? (host.openInBrowser(ready.id), host.hide()) : undefined)}>
              <PictureInPicture2 size={16} strokeWidth={1.75} aria-hidden />
            </button>
          </>}
          <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm kit-button--pill" aria-label={t('Close')} title={t('Close')} onClick={host.hide}>
            <X size={16} strokeWidth={1.75} aria-hidden />
          </button>
        </header>
        <VisualChatContext value={ready?.id}>
          <div className={pending || typeof PopupTranscript !== 'function' ? 'mini-popup__conversation mini-popup__question' : 'mini-popup__conversation'}>
            {pending ? <QuestionPreview text={pending.text} at={pending.at}>
              {pending.error ? <div className="chat-error-item" role="alert">
                <div className="chat-error" data-tone="muted"><span className="chat-error__words">{pending.error}</span></div>
                <div className="chat-error__buttons">
                  {pending.error === noModelPointer() && host.models && <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={host.models.open}>{t('Open Models')}</button>}
                  <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => void submitQuestion(pending)}>{t('Try again')}</button>
                  <button type="button" className="kit-button kit-button--ghost kit-button--sm" onClick={leaveQuestion}>{t('Back')}</button>
                </div>
              </div> : undefined}
            </QuestionPreview> : chat && typeof PopupTranscript === 'function' ? (
              <PopupTranscript chat={chat} host={host} />
            ) : first?.role === 'user' ? (
              <QuestionPreview text={plainTextOf(first.content)} at={first.timestamp}>{loadError || undefined}</QuestionPreview>
            ) : loadError || <div className="mini-popup__transcript-loading" role="status" aria-label={t('Loading…')}><Spinner /></div>}
          </div>
          {ready && <div className="mini-popup__composer">{composerEl}</div>}
        </VisualChatContext>
      </> : composerEl)}
    </div>
  );
}
