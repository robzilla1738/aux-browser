import {LoadingRows} from '../LoadingRows.tsx';
import {ArrowDown, ArrowUpRight, SquarePen, X} from 'lucide-react';
import {Fragment, lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode} from 'react';
import type {MenuItem} from '../composer/menus.ts';
import {hasNoModel as lacksModel} from '../composer/no-model.ts';
import {Composer} from '../composer/view/Composer.tsx';
import type {MessageTarget} from '../runs.ts';
import {providerQuestionsOf, type Chat} from '../session/store.ts';
import {Conversation} from '../view/Conversation.tsx';
import {preloadMarkdown} from '../view/Markdown.tsx';
import {ActivityAnnouncements} from '../view/ActivityAnnouncements.tsx';
import {ContextMeter} from '../composer/view/ContextMeter.tsx';
import {ErrorActionsContext, errorActionsOf, RowActionsContext} from '../view/row-actions.ts';
import {VisualChatContext} from '../visual/context.ts';
import {McpAppChat} from '../mcp/mcp-context.ts';
import {FileActionsContext, type FileActions} from '../view/changed-files.ts';
import {SubagentsProvider, type SubagentSource} from '../view/SubagentRows.tsx';
import {AuxCodeContext, type AuxCodeHost} from '../view/aux-code.ts';
import {CompareLink, type CompareLinkHost} from '../compare/CompareLink.tsx';
import type {ProjectChoice, ProjectPicker} from '../composer/view/Menus.tsx';
import type {ChatItem} from '../../app/chat-row.ts';
import {useChatWidth} from './chat-width.ts';
import {PanelChatMenu} from './PanelChatMenu.tsx';
import {t} from '../../strings/t.ts';
import {SwarmStrip} from '../../swarm/SwarmStrip.tsx';
import type {MentionList} from '../composer/mentions.ts';
import {useCodingKeys} from '../keys/use-coding-keys.ts';
import {useChatQoL} from '../composer/qol-context.ts';
import {SessionPills, useSessionActions} from '../session/SessionPills.tsx';
import {offeredChatActions, runChatAction, subscribeChatActions} from '../chat-actions.ts';


const LazyProviderQuestions = lazy(() => import('../composer/view/Suspension.tsx').then(module => ({default: module.ProviderQuestions})));
const LazyMacView = lazy(() => import('../mac-view/MacView.tsx').then(module => ({default: module.MacView})));

function ActivePreview({chat, children}: {chat: Chat; children?: ReactNode}) {
  const status = useSyncExternalStore(chat.session.subscribe, () => chat.session.get()?.status);
  const isRunning = status === 'running' || status === 'suspended';
  if (!isRunning) return <>{children}</>;
  return (
    <Suspense fallback={null}>
      <LazyMacView chat={chat} liveOnly>{children}</LazyMacView>
    </Suspense>
  );
}

function ProviderQuestions({chat}: {chat: Chat}) {
  const hasQuestions = useSyncExternalStore(
    chat.session.subscribe,
    () => providerQuestionsOf(chat.session.get()?.toolState).some(card => card.status === 'pending' || card.status === 'sending'),
  );
  if (!hasQuestions) return null;
  return (
    <Suspense fallback={null}>
      <LazyProviderQuestions chat={chat} />
    </Suspense>
  );
}

export type FrameHost = {
  newChat(): void;
  /** The panel only: the chat's own page in a tab, and closing the panel; `opening`, with its plan panel open. */
  openFullView?(opening?: 'plan-panel'): void;
  close?(): void;
  /** Opens another chat in this frame: a branch's parent. */
  openChat?(sessionId: string): void;
  /** The browser's folder picker, through the bridge. */
  pickFolder?(): Promise<{status?: string; path?: string}>;
  headerMiddle?: ReactNode;
  /** The full page's right controls: the Summary and the side panel opener. */
  headerEnd?: ReactNode;
  /** The panel only: the recent chats its title's menu lists (3.5), newest first. */
  recentChats?(limit: number): Promise<ChatItem[]>;
  /** The account's Projects, which a new chat's composer offers. */
  projects?: readonly ProjectChoice[];
  composerNote?: string;
  requiresProject?: boolean;
  /** The message field takes the keyboard as the page opens (a new chat's own page). */
  autoFocus?: boolean;
  /** Lets the composer's Project menu be opened by the page, filter as it is typed in, and make a Project in place. */
  projectPicker?: Omit<ProjectPicker, 'onChosen'>;
  headerStart?: ReactNode;
  /** The panel only: what follows the title, the chat's own folder (3.2). */
  headerAside?: ReactNode;
  /** A line over the composer: the dev servers the chat's agent started, each with Open and Stop (3.2, 4.2). */
  composerTop?: ReactNode;
  /** An optional floating pill centered alongside the scroll-to-bottom button above the composer. */
  statusPill?: ReactNode;
  tabView?: ReactNode;
  /** Opens a Settings page by its path (a memory file under a run, 6.6), where the page can. */
  openSettings?(path: string): void;
  /** A Settings page's address, where the page knows the account, so a link to it behaves as a link. */
  settingsHref?(path: string): string;
  /** What the transcript can do with the chat's files: the files a turn changed show only where the page gives it (9.6). */
  files?: FileActions;
  /** The sub-agents' preview items and live calls, and opening one (6.3); without it their rows show only their descriptions. */
  subagents?: SubagentSource;
  /** The Aux Code agents the chat started, for the hand-off card's status, and showing them all. */
  auxCode?: AuxCodeHost;
  /** A chat sent to several models at once leads back to them all, side by side, from its header. */
  compare?: CompareLinkHost;
  openSwarm?(swarmId: string): void;
};

export type ChatFrameProps = {
  chat: Chat;
  /** `side` is a chat inside the full page's side panel: no header of its own, the panel's tab strip is one. */
  frame: 'panel' | 'page' | 'side';
  host: FrameHost;
  target?: MessageTarget | undefined;
  mentionable?: readonly MenuItem[];
  /** What `@` offers: the open tabs and the chat's own (composer/mentions.ts). */
  mentions?: () => Promise<MentionList>;
  onRowDrawn?: (key: string) => void;
  onListDrawn?: () => void;
};

const chatKeys = new WeakMap<Chat, number>();
let keysGiven = 0;
/** A chat's own key, for React: each chat shown is drawn fresh, and a new chat that is made stays the one drawn. */
export function chatKey(chat: Chat): number {
  let key = chatKeys.get(chat);
  if (key === undefined) chatKeys.set(chat, (key = ++keysGiven));
  return key;
}

/** The transcript, subscribed to the transcript alone: nothing the composer does draws it again. */
function Transcript({chat, target, hasTurnRail, onRowDrawn, onListDrawn, onAwayFromBottom, scrollToBottomRef}: {chat: Chat; target?: MessageTarget | undefined; hasTurnRail: boolean; onRowDrawn: ((key: string) => void) | undefined; onListDrawn: (() => void) | undefined; onAwayFromBottom(isAway: boolean): void; scrollToBottomRef: {current: (() => void) | null}}) {
  const transcript = useSyncExternalStore(chat.transcript.subscribe, chat.transcript.get);
  const session = useSyncExternalStore(chat.session.subscribe, chat.session.get);
  const history = useSyncExternalStore(chat.history.subscribe, chat.history.get);
  // Each chat shown opens fresh, at its bottom.
  const isStreaming = transcript.stream.isStreaming || session?.status === 'running';
  useEffect(() => {
    if (isStreaming) void preloadMarkdown();
  }, [isStreaming]);
  return (
    <Fragment key={chatKey(chat)}>
      <ActivityAnnouncements session={session} rows={transcript.rows} isStreaming={isStreaming} />
      <Conversation target={target} hasTurnRail={hasTurnRail} rows={transcript.rows} history={history} loadEarlier={chat.loadEarlier} isStreaming={isStreaming} suspension={session?.suspension ?? undefined} onAwayFromBottom={onAwayFromBottom} scrollToBottomRef={scrollToBottomRef} {...(onRowDrawn ? {onRowDrawn} : {})} {...(onListDrawn ? {onListDrawn} : {})} />
    </Fragment>
  );
}

function Header({chat, frame, host}: Pick<ChatFrameProps, 'chat' | 'frame' | 'host'>) {
  const title = useSyncExternalStore(chat.session.subscribe, () => chat.session.get()?.title);
  const hasChat = useSyncExternalStore(chat.session.subscribe, () => chat.session.get() !== undefined);
  const chatId = useSyncExternalStore(chat.session.subscribe, () => chat.session.get()?.id);
  const shown = title || (hasChat ? t('Tasks') : t('New Session'));
  useEffect(() => void (frame === 'panel' ? (document.title = shown) : undefined), [frame, shown]);
  return (
    <header className="chat-frame__header">
      {frame === 'page' ? (
        <button type="button" className="kit-button kit-button--ghost kit-button--icon kit-button--pill" aria-label={t('New chat')} title={t('New chat')} onClick={host.newChat}>
          <SquarePen size={16} strokeWidth={1.75} aria-hidden />
        </button>
      ) : null}
      {frame === 'panel' ? host.headerStart : null}
      {host.headerMiddle ??
        (frame === 'panel' && host.recentChats && host.openChat ? (
          <span className="chat-frame__title">
            <PanelChatMenu title={hasChat ? shown : undefined} currentId={chatId} recentChats={host.recentChats} onChoose={host.openChat} />
          </span>
        ) : (
          <h1 className="chat-frame__title">{shown}</h1>
        ))}
      {host.compare && frame !== 'side' ? <CompareLink chat={chat} host={host.compare} /> : null}
      {frame === 'page' ? host.headerEnd : null}
      {frame === 'panel' ? (
        <div className="chat-frame__buttons">
          {host.headerAside}
          <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm kit-button--pill" aria-label={t('New session')} title={t('New chat')} onClick={host.newChat}>
            <SquarePen size={16} strokeWidth={1.75} aria-hidden />
          </button>
          {hasChat && host.openFullView ? (
            <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm kit-button--pill" aria-label={t('Open full view')} title={t('Open full view')} onClick={() => host.openFullView!()}>
              <ArrowUpRight size={16} strokeWidth={1.75} aria-hidden />
            </button>
          ) : null}
          {host.close ? (
            <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm kit-button--pill" aria-label={t('Close side panel')} title={t('Close side panel')} onClick={host.close}>
              <X size={16} strokeWidth={1.75} aria-hidden />
            </button>
          ) : null}
        </div>
      ) : null}
    </header>
  );
}

function StatusBar({chat, isAway, toBottom, extra}: {chat: Chat; isAway: boolean; toBottom(): void; extra?: ReactNode}) {
  const isReconnecting = useSyncExternalStore(chat.connection.subscribe, () => chat.connection.get().status === 'reconnecting');
  return (
    <div className="chat-frame__status">
      <SessionPills chat={chat} />
      {extra}
      {isAway ? (
        <button type="button" className="kit-button kit-button--outline kit-button--icon-xs kit-button--pill chat-frame__pill" aria-label={t('Jump to latest')} title={t('Jump to latest')} onClick={event => {
          if (event.detail === 0) event.currentTarget.closest('.chat-frame')?.querySelector<HTMLElement>('.composer-field')?.focus({preventScroll: true});
          toBottom();
        }}>
          <ArrowDown size={16} strokeWidth={1.75} aria-hidden />
        </button>
      ) : null}
      {isReconnecting ? <span className="chat-frame__pill chat-frame__pill--text">{t('Connection interrupted')}</span> : null}
    </div>
  );
}

export function ChatFrame({chat, frame, host, target, mentionable, mentions, onRowDrawn, onListDrawn}: ChatFrameProps) {
  const width = useChatWidth();
  const frameNode = useRef<HTMLDivElement>(null);
  const composerNode = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const composer = composerNode.current!;
    const frame = frameNode.current!;
    // The transcript runs under the composer down to its card's lower edge, not under the controls below the card.
    const measure = () => {
      const card = composer.querySelector('.composer-card');
      const reach = card ? card.getBoundingClientRect().bottom - composer.getBoundingClientRect().top : composer.offsetHeight;
      frame.style.setProperty('--aux-chat-under-composer', `${Math.max(0, reach)}px`);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(composer);
    return () => observer.disconnect();
  }, []);
  const [isAway, setAway] = useState(false);
  const scrollToBottom = useRef<(() => void) | null>(null);
  const hasChat = useSyncExternalStore(chat.session.subscribe, () => chat.session.get() !== undefined);
  const incognito = useSyncExternalStore(chat.choices.subscribe, () => chat.choices.get().incognito === true);
  const attach = {...(frame === 'page' && !hasChat && !host.requiresProject ? {incognito: {isOn: incognito, canChange: true, onChange: chat.setIncognito}} : {}), ...(host.pickFolder ? {pickFolder: host.pickFolder} : {})};
  const chatId = useSyncExternalStore(chat.session.subscribe, () => chat.session.get()?.id);
  // The coding shortcuts ask this chat for its actions while it is in focus, or the page's own chat (chat/keys).
  useCodingKeys(useChatQoL().daemon, chatId, frameNode, frame === 'side');
  const rowIndex = useSyncExternalStore(chat.rowIndex.subscribe, chat.rowIndex.get);
  const errorActions = useMemo(() => errorActionsOf(chat, host), [chat, host.openSettings, host.settingsHref]);
  const noRows = useSyncExternalStore(chat.transcript.subscribe, () => chat.transcript.get().rows.length === 0);
  const ready = useSyncExternalStore(chat.transcript.subscribe, () => chat.transcriptReady);
  const failure = useSyncExternalStore(chat.openFailure.subscribe, chat.openFailure.get);
  const opening = chat.openedExisting && !ready && !failure && noRows;
  const isEmpty = noRows && !hasChat && !opening;
  const hasNoModel = useSyncExternalStore(chat.models.subscribe, () => lacksModel(chat.models.get()));
  // An incognito chat is never handed to another (6.2c).
  const isIncognito = useSyncExternalStore(chat.session.subscribe, () => chat.session.get()?.incognito === true);
  // Fork, Undo, Redo, take back, Export and the plan panel, for the keys, ⌘K and the buttons alike.
  const forked = host.openChat;
  useSessionActions(chat, chatId, {openChat: forked, openPlan: frame === 'panel' && host.openFullView ? () => host.openFullView!('plan-panel') : undefined});
  const showsPlan = useSyncExternalStore(subscribeChatActions, () => chatId !== undefined && offeredChatActions(chatId).has('plan-panel'));
  const rowActions = useMemo(
    () => ({
      editMessage: chat.editMessage,
      rewind: chat.rewind,
      ...(forked ? {fork: (messageKey: string) => void chat.fork(messageKey).then(id => (id ? forked(id) : undefined)), busy: chat.busy} : {}),
      ...(showsPlan ? {openPlan: () => void runChatAction({action: 'plan-panel', chatId})} : {}),
      rowIndex,
      loadToolOutput: chat.loadToolOutput,
      ...(host.openChat ? {openChat: host.openChat} : {}),
      ...(host.openChat && !isIncognito ? {addToChat: (sessionId: string) => (chat.handTo(sessionId), host.openChat!(sessionId))} : {}),
      ...(host.openSettings ? {openSettings: host.openSettings} : {}),
    }),
    [chat, host.openChat, host.openSettings, rowIndex, isIncognito, showsPlan, chatId],
  );
  const body = (
    <VisualChatContext value={chatId}>
      <McpAppChat value={chat}>
      <ErrorActionsContext value={errorActions}>
      <RowActionsContext value={rowActions}>
        <FileActionsContext value={host.files}>
        <SubagentsProvider chat={chat} source={host.subagents}>
        <AuxCodeContext value={host.auxCode}>
        <div className="chat-frame__transcript">
          {opening && <LoadingRows kind="messages" />}
          <Transcript target={target} chat={chat} hasTurnRail={frame === 'page'} onRowDrawn={onRowDrawn} onListDrawn={onListDrawn} onAwayFromBottom={setAway} scrollToBottomRef={scrollToBottom} />
          {frame === 'page' || frame === 'panel' ? (
            <div className="live-views">
              <ActivePreview chat={chat}>{frame === 'page' ? host.tabView : null}</ActivePreview>
            </div>
          ) : null}
          {(frame === 'panel' || frame === 'page') && isEmpty ? (
            hasNoModel ? (
              <Welcome {...(host.openSettings ? {onModels: () => host.openSettings!('model')} : {})} />
            ) : (
              <span className="chat-frame__empty-mark aux-idle-mark" aria-hidden />
            )
          ) : null}
          <StatusBar chat={chat} isAway={isAway} toBottom={() => scrollToBottom.current?.()} extra={host.statusPill} />
        </div>
        </AuxCodeContext>
        </SubagentsProvider>
        </FileActionsContext>
      </RowActionsContext>
      </ErrorActionsContext>
      <div ref={composerNode} className="chat-frame__composer">
        {hasNoModel && !isEmpty && frame !== 'side' ? <p className="chat-frame__notice">{t('Connect an AI provider to start chatting')}</p> : null}
        {host.composerNote ? <p className="chat-frame__notice" role="status">{host.composerNote}</p> : null}
        <ProviderQuestions chat={chat} />
        {frame !== 'page' ? <SwarmStrip chat={chat} onOpenBoard={host.openSwarm} /> : null}
        {host.composerTop}
        <Composer
          chat={chat}
          placeholder={frame === 'page' || (frame === 'panel' && !hasChat) ? t('Message {1}, @ for context', 'Aux') : hasChat ? t('Reply, @ for context') : t('Ask Aux anything…')}
          {...(mentionable ? {mentionable} : {})}
          {...(mentions ? {mentions} : {})}
          onCommand={() => host.newChat()}
          attach={attach}
          isCompact={frame === 'panel'}
          {...(host.projects ? {projects: host.projects} : {})}
          {...(host.projectPicker ? {projectPicker: host.projectPicker} : {})}
          {...(host.autoFocus ? {autoFocus: true} : {})}
          {...(host.openSettings ? {onModelSettings: () => host.openSettings!('model')} : {})}
          {...(frame === 'page' || frame === 'panel' ? {footerEnd: <ContextMeter chat={chat} />} : {})}
        />
      </div>
      </McpAppChat>
    </VisualChatContext>
  );
  return (
    <div ref={frameNode} className="chat-frame" data-frame={frame} data-width={frame === 'page' ? width : undefined} data-chat-drop-zone data-chat-region>
      { }
      {frame === 'side' || (frame === 'page' && isEmpty) ? null : <Header chat={chat} frame={frame} host={host} />}
      {body}
    </div>
  );
}

function Welcome({onModels}: {onModels?(): void}) {
  return (
    <div className="chat-frame__welcome">
      <span className="chat-frame__welcome-mark aux-idle-mark" aria-hidden />
      <h2>{t('Hi, I’m Aux')}</h2>
      <p>{t('Connect a model to start.')}</p>
      {onModels ? (
        <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={onModels}>
          {t('Open Models')}
        </button>
      ) : null}
    </div>
  );
}
