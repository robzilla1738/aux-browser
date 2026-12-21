import {LoadingRows} from '../chat/LoadingRows.tsx';
import {Skeleton} from '../settings/kit/Kit.tsx';
import {listenForPick, type DeveloperBrowser} from './developer.ts';
import {useDeveloperActions} from './use-developer-actions.ts';
import {useContinueInTerminal} from '../continue/hand-back.tsx';
import '../chat/view/chat.css';
import '../chat/view/qol.css';
import '../chat/frame/frame.css';
import {Check, ChevronRight, CircleDot, Clock, Eye, EyeOff, GitPullRequest, MessageSquare, Repeat, Settings, SlidersHorizontal, X} from 'lucide-react';
import {lazy, Suspense, useEffect, useCallback, useId, useMemo, useRef, useState, useSyncExternalStore} from 'react';
import {githubDraftText, type GitHubDraft} from '../chat/code/github-task.ts';
import type {MessageTarget} from '../chat/runs.ts';
import {messageKey} from '../chat/messages.ts';
import {ChatFrame} from '../chat/frame/ChatFrame.tsx';
import {chatHost} from '../chat/frame/hosts.ts';
import type {Chat, MadeChat} from '../chat/session/store.ts';
import {RowMenu} from '../settings/kit/Kit.tsx';
import {AUX_CODE_TAB, CANVAS_TAB, CHANGES_TAB, fileTab, PLAN_TAB, REPOSITORY_FILES_TAB, sideChatTab, SIMULATOR_TAB, SUBAGENTS_TAB, SWARM_TAB, TERMINAL_TAB, withAuxCode, withoutTab, withTab, type PanelTab} from './aside.ts';
import {useAuxCodeAgents} from './AuxCodeTab.tsx';
import type {PreviewItem} from '../chat/view/subagents.ts';
import {appFiles, chatFileActions} from './chat-files.ts';
import {AsideControls, CLOSED_PANEL, useCanvasCount, useChatOutputs, type PanelState} from './chat-aside-shell.tsx';
import {ChatSummary} from './ChatSummary.tsx';
import {CompilePlaybookDialog} from './CompilePlaybookDialog.tsx';
import {FolderMenu, RunningServers, useChatFolder, type WorkspaceEnv} from './ChatFolder.tsx';
import {dispatchCodeCard, type CodeAsk, type DevServer, type ThreadSubject} from '../chat/code/code.ts';
import {CHAT_MENU_WIDTH, useChatMenu} from './ChatMenu.tsx';
import {runChatAction, useChatActions} from '../chat/chat-actions.ts';
import {useServedChatActions} from '../chat/keys/serve.ts';
import type {ChatCompilePreview} from '../platform/playbooks.ts';
import {chatTabTitle, type ChatOpening} from './chat-row.ts';
import {CodeChatTools} from '../chat/code/CodeChatTools.tsx';
import {CodeHostProvider} from '../chat/code/CodeHostProvider.tsx';
import {PrChecksPopover} from '../chat/code/PrChecksPopover.tsx';
import {invalidateCode} from '../chat/code/data.ts';
import {useChatCode} from '../chat/code/use-chat-code.ts';
import {isTerminalOpen, readStored, setTerminalOpen, writeStored} from '../chat/code/hooks.ts';
import {swarmPanelKey} from '../chat/code/stored.ts';
import {SwarmStrip} from '../swarm/SwarmStrip.tsx';
import {useSwarmArrival} from '../swarm/use-swarm.ts';
import type {AppEnv} from './env.ts';
import {useProjectChoices} from './project-choices.ts';
import {t} from '../strings/t.ts';
import {pageMentions} from '../chat/composer/mentions.ts';
import {compareLink, toCompare} from './compare-route.ts';
import {AgentTabView} from '../chat/agent-tabs/AgentTabView.tsx';
import {auxAddress} from '../platform/pages.ts';
import {useChatTabIcon} from './chat-tab-icon.ts';
import {preloadMarkdown} from '../chat/view/Markdown.tsx';
import {ChatQoLContext, type ChatQoLServices, type ReadAloudRequest, type SideChatSeed} from '../chat/composer/qol-context.ts';
import {SelectionToolbar, type PassageSelection} from '../chat/view/SelectionToolbar.tsx';
import {TimelineMinimap} from '../chat/view/TimelineMinimap.tsx';
import {ReadAloudBar, useReadAloud} from '../chat/view/ReadAloudBar.tsx';
import {MenuShortcut, menuShortcutAttrs, moveBetweenItems, useMenuFocus} from '../kit/menu-keys.ts';
import {useMenuBounds} from '../kit/use-menu-bounds.ts';
import {nextVisibilityMode} from '../chat/view/VisibilityMode.ts';
import {setVisibilityMode, useVisibilityMode, visibilityModes, type VisibilityMode} from '../chat/frame/tool-visibility.ts';

const SidePanel = lazy(() => import('./ChatAside.tsx').then(module => ({default: module.SidePanel})));
const ProjectDialog = lazy(() => import('../settings/pages/ProjectDialog.tsx').then(module => ({default: module.ProjectDialog})));
const RelatedGitHubChats = lazy(() => import('./PullRequestLinks.tsx').then(module => ({default: module.RelatedGitHubChats})));
const ShortcutSheet = lazy(() => import('../chat/composer/view/ShortcutSheet.tsx').then(module => ({default: module.ShortcutSheet})));

/** A chat whose agent started no dev server. */
const NO_SERVERS: readonly DevServer[] = [];

type Named = {id: string; name: string};

function PageServers({env, chat, servers}: {env: AppEnv; chat: Chat; servers: readonly DevServer[]}) {
  const session = useSyncExternalStore(chat.session.subscribe, chat.session.get);
  const workspace = useMemo((): WorkspaceEnv => ({daemon: env.daemon, account: async () => Number(env.accountId), bridge: env.bridge, subscribe: env.subscribe,
    fail: title => env.toaster.show({kind: 'error', title}), openPage: env.openBeside ?? env.open}), [env]);
  return session ? <RunningServers env={workspace} sessionId={session.id} servers={servers} onStopped={() => invalidateCode(session.id, ['status'])} /> : null;
}

/** Compact monochrome PR/Issue chip pinned in the thread header when linked; returns null (0px) when unlinked. */
export function SubjectChip({subject, onOpen}: {subject: ThreadSubject | null | undefined; onOpen(url: string): void}) {
  if (!subject) return null;
  const isPull = subject.kind === 'pull';
  const checkIcon = isPull && subject.checks === 'passing'
    ? <Check className="app-subject-chip__check" data-state="passing" size={11} strokeWidth={1.75} aria-hidden />
    : isPull && subject.checks === 'failing'
      ? <X className="app-subject-chip__check" data-state="failing" size={11} strokeWidth={1.75} aria-hidden />
      : isPull && subject.checks === 'pending'
        ? <Clock className="app-subject-chip__check" data-state="pending" size={11} strokeWidth={1.75} aria-hidden />
        : null;
  const reviewWord = isPull && subject.review === 'approved'
    ? t('Approved')
    : isPull && subject.review === 'changes-requested'
      ? t('Changes requested')
      : isPull && subject.review === 'review-required'
        ? t('Review needed')
        : null;
  const unresolved = isPull && (subject.unresolvedComments ?? 0) > 0 ? subject.unresolvedComments! : 0;
  const tooltip = [
    `${isPull ? t('PR #{1}', subject.number) : t('Issue #{1}', subject.number)} · ${subject.title}`,
    isPull && subject.checks ? (subject.checks === 'passing' ? t('Checks passing') : subject.checks === 'failing' ? t('Checks failing') : t('Checks running')) : null,
    reviewWord,
    unresolved > 0 ? t('{1} unresolved', unresolved) : null,
  ].filter(Boolean).join(' · ');

  const props = {className: 'app-subject-chip', title: tooltip, 'aria-label': tooltip, 'data-kind': subject.kind, 'data-state': subject.state};
  const content = (
    <>
      {isPull ? <GitPullRequest size={12} strokeWidth={1.75} aria-hidden /> : <CircleDot size={12} strokeWidth={1.75} aria-hidden />}
      <span className="app-subject-chip__num">#{subject.number}</span>
      {checkIcon}
      {isPull && subject.review === 'approved' ? <span className="app-subject-chip__sep" aria-hidden>·</span> : null}
      {isPull && subject.review === 'approved' ? <span className="app-subject-chip__review">{t('Approved')}</span> : null}
      {isPull && subject.review === 'changes-requested' ? <span className="app-subject-chip__sep" aria-hidden>·</span> : null}
      {isPull && subject.review === 'changes-requested' ? <span className="app-subject-chip__review" data-tone="warn">{t('Changes')}</span> : null}
      {unresolved > 0 ? (
        <span className="app-subject-chip__comments">
          <MessageSquare size={11} strokeWidth={1.75} aria-hidden />
          {unresolved}
        </span>
      ) : null}
    </>
  );
  if (subject.kind === 'pull') return <PrChecksPopover number={subject.number} title={subject.title} url={subject.url}
    state={subject.state} checksSummary={subject.checks} trigger={trigger => <button {...props} {...trigger}>{content}</button>} />;
  return <a {...props} href={subject.url} onClick={event => { event.preventDefault(); onOpen(subject.url); }}>{content}</a>;
}

function Crumbs({env, chat, subject, compilePreview}: {env: AppEnv; chat: Chat; subject?: ThreadSubject | null; compilePreview?: ChatCompilePreview | undefined}) {
  const session = useSyncExternalStore(chat.session.subscribe, chat.session.get);
  const workspace = useMemo((): WorkspaceEnv => ({daemon: env.daemon, account: async () => Number(env.accountId), bridge: env.bridge, subscribe: env.subscribe,
    fail: title => env.toaster.show({kind: 'error', title}), openPage: env.openBeside ?? env.open}), [env]);
  // A chat with no Project shows the folder Aux made for it where the Project would be.
  const folder = useChatFolder(workspace, session?.projectId ? undefined : session?.id);
  const [project, setProject] = useState<Named>();
  const [parent, setParent] = useState<{id: string; title?: string}>();
  useEffect(() => {
    if (!session?.projectId) return setProject(undefined);
    void env.daemon.query('projects.list', {accountId: Number(env.accountId)}).then(list => setProject(((list ?? []) as Named[]).find(each => each.id === session.projectId)), () => {});
  }, [session?.projectId]);
  useEffect(() => {
    if (!session?.parentId) return setParent(undefined);
    void env.daemon.query('sessions.get', {accountId: Number(env.accountId), sessionId: session.parentId}).then(found => setParent(found as {id: string; title?: string}), () => setParent({id: session.parentId!}));
  }, [session?.parentId]);
  const title = session?.title || t('New chat');
  // The tab reads "<chat> ⋅ Chats", with the dot operator Aux's pages use in a tab title (tokens.css).
  useEffect(() => void (document.title = `${chatTabTitle(title)} ⋅ ${t('Chats')}`), [title]);
  useChatTabIcon();
  const item = {id: session?.id ?? '', title: session?.title, projectId: session?.projectId ?? null, pinned: Boolean(session?.pinnedAt), status: session?.status ?? 'idle', updatedAt: '', ...(session?.model ? {model: session.model} : {})};
  const menu = useChatMenu(env, item, () => void chat.refresh(), {
    withReadState: false,
    hasTerminal: true,
    compilePreview,
    onGone: () => env.navigate(`/u/${env.accountId}/tasks/new${session?.projectId ? `?${new URLSearchParams({projectId: session.projectId})}` : ''}`, 'replace'),
  });
  // ⌘K over this tab lists what the chat can do now and this menu's items, and runs them here (chat/keys/serve.ts).
  useServedChatActions(session?.id, title, menu.actions);
  return (
    <div className="app-crumbs">
      <nav className="app-crumbs__list" aria-label={t('Breadcrumbs')}>
        {project ? (
          <>
            <a className="app-crumb" href={`#/u/${env.accountId}/projects/${encodeURIComponent(project.id)}`}>
              {project.name}
            </a>
            <ChevronRight className="app-crumbs__gap" size={14} strokeWidth={1.75} aria-hidden />
          </>
        ) : folder && session ? (
          <>
            <FolderMenu env={workspace} sessionId={session.id} title={session.title || ''} folder={folder} look="crumb"
              isBusy={session.status === 'running' || session.status === 'suspended'} onMoved={() => void chat.refresh()} />
            <ChevronRight className="app-crumbs__gap" size={14} strokeWidth={1.75} aria-hidden />
          </>
        ) : null}
        {parent ? (
          <>
            <a className="app-crumb" href={`#/u/${env.accountId}/tasks/${encodeURIComponent(parent.id)}`}>
              <span className="app-crumb__keep">{t('Started by')}</span> <span className="app-crumb__cut">{parent.title || t('another chat')}</span>
            </a>
            <ChevronRight className="app-crumbs__gap" size={14} strokeWidth={1.75} aria-hidden />
          </>
        ) : null}
        <h1 className="app-crumb app-crumb--current">{title}</h1>
        {session?.trigger?.type === 'standalone-routine' ? <Repeat className="app-crumbs__mark" size={14} strokeWidth={1.75} aria-label={t('Routine')} /> : null}
      </nav>
      <SubjectChip subject={subject} onOpen={env.open} />
      {session ? (
        <>
          <RowMenu label={t('Chat options')} width={CHAT_MENU_WIDTH} actions={menu.actions} />
          {menu.dialogs}
        </>
      ) : null}
    </div>
  );
}

/** The panel tabs a chat kept open when it was last shown: its swarm's board, then the terminal when that was in front. */
const keptTabs = (chatId: string): PanelTab[] => [...readStored(swarmPanelKey(chatId), null) === '1' ? [SWARM_TAB] : [], ...isTerminalOpen(chatId) ? [TERMINAL_TAB] : []];

const developerFromHash = () => new URLSearchParams(globalThis.location?.hash.split('?')[1]).get('developer');
const subscribeHash = (changed: () => void) => {
  window.addEventListener('hashchange', changed);
  return () => window.removeEventListener('hashchange', changed);
};

export function ChatPage({env, chatId, target, action}: {env: AppEnv; chatId: string; target?: MessageTarget | undefined; action?: ChatOpening | undefined}) {
  // Warm MarkdownRenderer in parallel with transcript fetch when opening an existing chat.
  useEffect(() => void preloadMarkdown(), [chatId]);
  const chat = useMemo(() => env.openedChat(chatId), [chatId]);
  useEffect(() => () => chat.close(), [chat]);
  const developerId = useSyncExternalStore(subscribeHash, developerFromHash, developerFromHash);
  useEffect(() => {
    const browser = (globalThis as {chrome?: DeveloperBrowser}).chrome;
    if (browser?.runtime?.onMessage && browser.tabs) return listenForPick(chat, env.accountId, browser, developerId);
  }, [chat, env.accountId, developerId]);
  // A coding chat's Code card, quick open and terminal share the page's daemon calls for the chat (4.5).
  return (
    <CodeHostProvider
      daemon={env.daemon}
      accountId={Number(env.accountId)}
      sessionId={chatId}
      chat={chat}
      toast={(kind, title, action) => env.toaster.show({kind, title, ...(action ? {action} : {})})}
      openChat={env.openChat}
      openTab={env.open}
      openBeside={env.openBeside ?? env.open}
      {...(env.openDevPreview ? {openDevPreview: env.openDevPreview} : {})}
      {...(env.pickFolder ? {pickFolder: env.pickFolder} : {})}
    >
      <ChatPageBody env={env} chat={chat} chatId={chatId} target={target} action={action} />
    </CodeHostProvider>
  );
}

/** Workspace browser tabs that stayed open after the person cancelled a beforeunload prompt on chat switch. */
const retainedWorkspaceTabs = new Map<string, PanelTab[]>();

const VISIBILITY_KEYS: Readonly<Record<VisibilityMode, string>> = {
  'show-all': 'a',
  'hide-successful': 'e',
  'hide-all': 'h',
  zen: 'z',
};

/** Compact monochrome header control for switching tool/step visibility modes (Show all / Hide successful / Hide all / Zen). */
function VisibilityToggle({mode, onSettings}: {mode: VisibilityMode; onSettings(): void}) {
  const id = useId();
  const anchor = `--vis-${id.replaceAll(':', '')}`;
  const [isOpen, setOpen] = useState(false);
  const {trigger, popup} = useMenuBounds(isOpen, 224, 320, 'below-end');
  const menuFocus = useMenuFocus();
  const modes = visibilityModes();
  const current = modes.find(item => item.mode === mode) ?? modes[0]!;
  const isFiltered = mode !== 'show-all';
  const Icon = mode === 'zen' ? SlidersHorizontal : isFiltered ? EyeOff : Eye;
  const close = useCallback(() => {
    if (popup.current?.matches(':popover-open')) popup.current.hidePopover();
  }, [popup]);
  // Native light dismissal only sees clicks inside this document. Another
  // tab or pane takes window focus without sending the chat a pointer event.
  useEffect(() => {
    if (!isOpen) return;
    // Empty draggable sidebar space can leave focus in this document.
    // A background window can also change tabs without a second blur.
    const onVisibilityChange = () => { if (document.hidden) close(); };
    document.addEventListener('aux-native-outside-press', close);
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('blur', close);
    return () => {
      document.removeEventListener('aux-native-outside-press', close);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('blur', close);
    };
  }, [isOpen, close]);
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={`kit-button kit-button--ghost kit-button--pill ${isFiltered ? 'chat-visibility-trigger chat-visibility-trigger--active' : 'kit-button--icon chat-visibility-trigger'}`}
        data-active={isFiltered || undefined}
        aria-label={t('Tool visibility: {1}', current.label)}
        title={isOpen ? undefined : t('Tool visibility: {1} (⌘⇧H)', current.label)}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        aria-controls={id}
        popoverTarget={id}
        style={{anchorName: anchor}}
        onClick={menuFocus.onClick}
      >
        <Icon size={16} strokeWidth={1.75} aria-hidden />
        {isFiltered ? <span>{current.shortLabel}</span> : null}
      </button>
      <div
        ref={popup}
        id={id}
        popover="auto"
        data-menu-open={isOpen ? 'true' : undefined}
        className="kit-menu kit-menu--end chat-visibility-menu"
        style={{positionAnchor: anchor}}
        role="menu"
        aria-label={t('Tool visibility')}
        onKeyDown={moveBetweenItems}
        onToggle={menuFocus.onToggle}
        onBeforeToggle={event => {
          if (event.target === event.currentTarget) {
            menuFocus.onBeforeToggle(event);
            setOpen(event.newState === 'open');
          }
        }}
      >
        <div className="kit-menu__label kit-menu__label--split">
          {t('Tool visibility')}
          <kbd className="kit-menu__shortcut" aria-hidden>⌘⇧H</kbd>
        </div>
        {modes.map(option => {
          const shortcut = VISIBILITY_KEYS[option.mode];
          return (
            <button
              key={option.mode}
              type="button"
              role="menuitemradio"
              aria-checked={option.mode === mode}
              aria-description={option.description}
              title={option.description}
              className="kit-menu__item"
              {...menuShortcutAttrs(shortcut)}
              onClick={() => { close(); setVisibilityMode(option.mode); }}
            >
              <Check size={16} strokeWidth={1.75} aria-hidden />
              {option.label}
              <MenuShortcut shortcutKey={shortcut} />
            </button>
          );
        })}
        <hr className="kit-menu__separator" />
        <button type="button" role="menuitem" className="kit-menu__item" onClick={() => { close(); onSettings(); }}>
          <Settings size={16} strokeWidth={1.75} aria-hidden />
          {t('Chat messages')}
          <ChevronRight className="kit-menu__check kit-menu__chevron" size={14} strokeWidth={1.75} aria-hidden />
        </button>
      </div>
    </>
  );
}

function ChatPageBody({env, chat, chatId, target, action}: {env: AppEnv; chat: Chat; chatId: string; target?: MessageTarget | undefined; action?: ChatOpening | undefined}) {
  const pageRef = useRef<HTMLDivElement>(null);
  const visibilityMode = useVisibilityMode();
  const [readAloudReq, setReadAloudReq] = useState<ReadAloudRequest>();
  const [isSpeakingRowVisible, setSpeakingRowVisible] = useState(true);
  const stopReadAloud = useCallback(() => setReadAloudReq(undefined), []);
  const notifyReadAloudError = useCallback((title: string) => env.toaster.show({kind: 'error', title}), [env.toaster]);
  const readAloud = useReadAloud(readAloudReq, {daemon: env.daemon, accountId: Number(env.accountId), onClose: stopReadAloud, onError: notifyReadAloudError});
  useEffect(() => {
    setReadAloudReq(undefined);
  }, [chatId]);
  // Float the micro-capsule only when the speaking message's action row scrolls out of view.
  useEffect(() => {
    if (!readAloudReq) {
      setSpeakingRowVisible(true);
      return;
    }
    const runKey = readAloudReq.runKey;
    const scroller = pageRef.current?.querySelector<HTMLElement>('.chat-list');
    const runEl = runKey ? scroller?.querySelector<HTMLElement>(`.chat-run[data-run-key="${CSS.escape(runKey)}"]`) : null;
    const target = runEl?.querySelector<HTMLElement>('.chat-run__actions') ?? runEl;
    if (!scroller || !target) {
      setSpeakingRowVisible(false);
      return;
    }
    const check = () => {
      const sBox = scroller.getBoundingClientRect();
      const tBox = target.getBoundingClientRect();
      // Keep the inline row as the sole control whenever it sits visibly above the composer glass.
      const composerTop = pageRef.current?.querySelector<HTMLElement>('.chat-frame__composer')?.getBoundingClientRect().top ?? sBox.bottom;
      const visibleBottom = Math.min(sBox.bottom, composerTop);
      setSpeakingRowVisible(tBox.bottom > sBox.top + 4 && tBox.top < visibleBottom - 4);
    };
    check();
    const observer = typeof IntersectionObserver !== 'undefined'
      ? new IntersectionObserver(check, {root: scroller, threshold: [0, 0.25, 1]})
      : undefined;
    observer?.observe(target);
    scroller.addEventListener('scroll', check, {passive: true});
    window.addEventListener('resize', check);
    return () => {
      observer?.disconnect();
      scroller.removeEventListener('scroll', check);
      window.removeEventListener('resize', check);
    };
  }, [readAloudReq]);
  const [showsShortcuts, setShowsShortcuts] = useState(false);
  const [sideChatSeeds, setSideChatSeeds] = useState<Record<string, SideChatSeed>>({});
  const mentions = useMemo(() => pageMentions(env.bridge, env.daemon, () => chat.session.get()?.id), [chat]);
  const outputs = useChatOutputs(env, chat, chatId);
  const codeStatus = useChatCode(env.subscribe);
  const isCoding = !!codeStatus?.repo;
  const [panel, changePanel] = useState<PanelState>(() => {
    const retained = retainedWorkspaceTabs.get(chatId);
    if (retained?.length) {
      retainedWorkspaceTabs.delete(chatId);
      let tabs: PanelTab[] = [];
      let active: string | undefined;
      for (const tab of retained) {
        const next = withTab(tabs, tab);
        tabs = next.tabs;
        active = next.active;
      }
      for (const kept of keptTabs(chatId)) {
        const next = withTab(tabs, kept);
        tabs = next.tabs;
        active = next.active;
      }
      return {...CLOSED_PANEL, tabs, active, isOpen: true};
    }
    const kept = keptTabs(chatId).reduce<{tabs: PanelTab[]; active: string | undefined}>((state, tab) => withTab(state.tabs, tab), {tabs: [], active: undefined});
    return kept.tabs.length ? {...CLOSED_PANEL, ...kept, isOpen: true} : CLOSED_PANEL;
  });
  const [hasMountedPanel, setMountedPanel] = useState(() => panel.isOpen);
  if (panel.isOpen && !hasMountedPanel) setMountedPanel(true);
  const openWorkspaceTabs = useRef(panel.tabs);
  openWorkspaceTabs.current = panel.tabs;
  useEffect(() => () => {
    const browsers = openWorkspaceTabs.current.filter(tab => tab.kind === 'browser');
    if (!browsers.length) return;
    // Close workspace browser tabs sequentially so beforeunload dialogs never stack; if the person clicks Stay
    // on a dirty page (native closes cancel with closing === false), keep that live guest reachable by restoring
    // this chat instead of orphaning an unreachable WebContents.
    void (async () => {
      const stayed: PanelTab[] = [];
      for (const tab of browsers) {
        const result = await env.workspaceBrowser(tab.id, 'close').catch(() => undefined);
        if (!result?.closing) continue;
        const settled = await new Promise<'closed' | 'stayed'>(resolve => {
          let done = false;
          const finish = (outcome: 'closed' | 'stayed') => {
            if (done) return;
            done = true;
            stop?.();
            clearTimeout(timer);
            resolve(outcome);
          };
          const stop = env.subscribeWorkspaceBrowser?.(event => {
            if (event.id !== tab.id) return;
            if (event.action === 'closed') finish('closed');
            else if (event.action === 'state' && event.state && !event.state.closing) finish('stayed');
          });
          // Fallback if no event bus is present (e.g., older native build or tests): close completes silently.
          const timer = setTimeout(() => finish('closed'), env.subscribeWorkspaceBrowser ? 60_000 : 0);
        });
        if (settled === 'stayed') {
          stayed.push(tab);
          // Leave any remaining tabs open too since the person chose to stay on this chat.
          const rest = browsers.slice(browsers.indexOf(tab) + 1);
          stayed.push(...rest);
          break;
        }
      }
      if (stayed.length) {
        retainedWorkspaceTabs.set(chatId, stayed);
        env.navigate(`/u/${env.accountId}/tasks/${encodeURIComponent(chatId)}`, 'replace');
      }
    })();
  }, [chatId, env]);
  const terminalVisible = panel.isOpen && panel.active === TERMINAL_TAB.key;
  useEffect(() => {
    setTerminalOpen(chatId, terminalVisible);
  }, [chatId, terminalVisible]);
  const isSwarmKept = panel.isOpen && panel.tabs.some(tab => tab.kind === 'swarm');
  useEffect(() => {
    writeStored(swarmPanelKey(chatId), isSwarmKept ? '1' : null);
  }, [chatId, isSwarmKept]);
  const openPanelTab = useCallback((tab: PanelTab) => changePanel(current => ({...current, ...withTab(current.tabs, tab), isOpen: true})), []);
  // The Canvas (chat/code/CanvasPanel.tsx): an artifact the agent makes opens it beside the chat, as a swarm opens its board.
  const showCanvas = useCallback((artifactId?: string) => openPanelTab(artifactId ? {...CANVAS_TAB, artifactId} : CANVAS_TAB), [openPanelTab]);
  const canvasCount = useCanvasCount(env, chatId, showCanvas);
  const isCanvasShown = panel.isOpen && (panel.active === CANVAS_TAB.key || panel.secondary === CANVAS_TAB.key);
  const toggleCanvas = () => isCanvasShown && panel.active === CANVAS_TAB.key ? changePanel({...panel, isOpen: false, isExpanded: false}) : showCanvas();
  const openSideChat = useCallback((seed: SideChatSeed) => {
    const tab = sideChatTab(crypto.randomUUID());
    setSideChatSeeds(prev => ({...prev, [tab.key]: seed}));
    openPanelTab(tab);
  }, [openPanelTab]);
  const consumeSideChatSeed = useCallback((tabKey: string) => {
    setSideChatSeeds(prev => {
      if (!(tabKey in prev)) return prev;
      const next = {...prev};
      delete next[tabKey];
      return next;
    });
  }, []);
  const jumpToTurn = useCallback((turnKey: string) => {
    const root = pageRef.current;
    const scroller = root?.querySelector<HTMLElement>(':scope > .chat-frame .chat-list') ?? root?.querySelector<HTMLElement>('.chat-list');
    if (!scroller) return;
    const event = new CustomEvent('aux:jump-to-turn', {cancelable: true, detail: {turnKey}});
    scroller.dispatchEvent(event);
    if (event.defaultPrevented) return;
    const el = scroller.querySelector<HTMLElement>(`.chat-turn[data-turn="${CSS.escape(turnKey)}"]`);
    if (!el) return;
    if (scroller.scrollTop > 0) scroller.dispatchEvent(new WheelEvent('wheel', {deltaY: -1, bubbles: true}));
    el.scrollIntoView({block: 'center', behavior: 'auto'});
    el.dataset.jumpPulse = 'true';
    setTimeout(() => { delete el.dataset.jumpPulse; }, 1_200);
  }, []);
  const jumpToNextChat = useCallback(() => {
    const accountId = Number(env.accountId);
    void env.daemon.query('sessions.needsYou', {accountId, excludeSessionId: chatId}).then(
      raw => {
        const items = (raw as {items?: Array<{sessionId: string}>} | undefined)?.items;
        if (Array.isArray(items) && items.length > 0) {
          env.openChat(items[0]!.sessionId);
          return;
        }
        return env.daemon.query('sessions.listPreviewItems', {accountId, compact: true, limit: 30}).then(listRaw => {
          const list = Array.isArray(listRaw) ? listRaw as Array<{id: string; status?: string; unread?: boolean}> : [];
          const next = list.find(item => item.id !== chatId && item.status === 'suspended')
            ?? list.find(item => item.id !== chatId && item.unread);
          if (next) env.openChat(next.id);
          else env.navigate(`/u/${env.accountId}/tasks/new${chat.session.get()?.projectId ? `?${new URLSearchParams({projectId: chat.session.get()!.projectId!})}` : ''}`);
        });
      },
      () => env.daemon.query('sessions.listPreviewItems', {accountId, compact: true, limit: 30}).then(listRaw => {
        const list = Array.isArray(listRaw) ? listRaw as Array<{id: string; status?: string; unread?: boolean}> : [];
        const next = list.find(item => item.id !== chatId && item.status === 'suspended')
          ?? list.find(item => item.id !== chatId && item.unread);
        if (next) env.openChat(next.id);
        else env.navigate(`/u/${env.accountId}/tasks/new${chat.session.get()?.projectId ? `?${new URLSearchParams({projectId: chat.session.get()!.projectId!})}` : ''}`);
      }, () => {
        env.navigate(`/u/${env.accountId}/tasks/new`);
      }),
    );
  }, [chat, chatId, env]);
  // Global keyboard shortcuts for ChatPage: ⌘/ (ShortcutSheet), ⌘⇧H (cycle visibility mode), ⌘⇧Z (Zen mode).
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.repeat) return;
      if (event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && event.key === '/') {
        event.preventDefault();
        setShowsShortcuts(current => !current);
        return;
      }
      if (event.metaKey && event.shiftKey && !event.ctrlKey && !event.altKey) {
        const lower = event.key.toLowerCase();
        if (lower === 'h') {
          event.preventDefault();
          setVisibilityMode(nextVisibilityMode(visibilityMode));
        } else if (lower === 'z') {
          const targetEl = event.target as HTMLElement | null;
          // Do not intercept Redo (⌘⇧Z) while typing inside an editable input.
          if (targetEl?.closest('input, textarea, [contenteditable="true"]')) return;
          event.preventDefault();
          setVisibilityMode(visibilityMode === 'zen' ? 'show-all' : 'zen');
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [visibilityMode]);
  const handleCite = useCallback((sel: PassageSelection) => {
    void chat.attach({
      id: `cite:${crypto.randomUUID()}`,
      type: 'selection',
      sourceKind: 'chat',
      selectionKind: 'text',
      name: sel.text.slice(0, 72),
      text: sel.text,
      ...(sel.turnKey ? {turnKey: sel.turnKey} : {}),
      note: '',
    });
    requestAnimationFrame(() => pageRef.current?.querySelector<HTMLElement>(':scope > .chat-frame .composer-field')?.focus());
  }, [chat]);
  const qolServices = useMemo((): ChatQoLServices => ({
    daemon: env.daemon,
    accountId: Number(env.accountId),
    openSettings: path => env.open(auxAddress(`/u/${env.accountId}/settings/${path}`)),
    openSideChat,
    readAloud: req => setReadAloudReq(req),
    ...(readAloud ? {readAloudState: readAloud.state} : {}),
    jumpToTurn,
    jumpToNextChat,
    openShortcuts: () => setShowsShortcuts(true),
    notify: (kind, title) => env.toaster.show({kind, title}),
  }), [env, jumpToNextChat, jumpToTurn, openSideChat, readAloud]);
  useEffect(() => {
    return env.subscribe?.(['code:simulator-open'], ({data}) => {
      if (data.accountId !== Number(env.accountId) || data.sessionId !== chatId || typeof data.deviceId !== 'string') return;
      invalidateCode(chatId, ['simulatorDevices']);
      openPanelTab({...SIMULATOR_TAB, deviceId: data.deviceId});
    });
  }, [env, chatId, openPanelTab]);
  const openFile = useCallback((path: string) => openPanelTab(fileTab(path)), [openPanelTab]);
  const openRepoFile = (path: string) => openPanelTab({...REPOSITORY_FILES_TAB, path});
  const showTerminal = useCallback(() => openPanelTab(TERMINAL_TAB), [openPanelTab]);
  useContinueInTerminal(env, chatId, showTerminal);
  useDeveloperActions(env, chatId, showTerminal, openPanelTab);
  const showSwarm = useCallback(() => openPanelTab(SWARM_TAB), [openPanelTab]);
  // A swarm this chat starts (or its agent does) opens its board in the panel as it begins.
  useSwarmArrival(chatId, showSwarm);
  // The terminal comes and goes with its shortcut (⌃` unless the person chose other keys, chat/keys/keymap.ts) or from ⌘K;
  // the next chat that needs you likewise.
  // The page's actions are for the chat its frame shows, which asks by that chat's own id (chat/keys/use-coding-keys.ts).
  const shownId = useSyncExternalStore(chat.session.subscribe, () => chat.session.get()?.id) ?? chatId;
  useChatActions(shownId, {
    terminal: () => {
      if (terminalVisible) {
        changePanel(current => {
          const next = withoutTab(current.tabs, TERMINAL_TAB.key, current.active);
          return {...current, ...next, isOpen: next.tabs.length > 0, isExpanded: current.isExpanded && next.tabs.length > 0};
        });
        requestAnimationFrame(() => {
          const selected = document.querySelector<HTMLElement>('.app-panel__tabs [aria-selected="true"]');
          (selected ?? document.querySelector<HTMLElement>('.app-aside-controls__panel'))?.focus();
        });
        return;
      }
      showTerminal();
    },
    'next-needs-you': () => jumpToNextChat(),
  });
  // The Code card's actions, for a chat in a git repository: each opens the side panel at Changes, and all but Changes
  // leave the card an ask it answers once it is on screen (CodeCard.tsx).
  const askCode = (ask: CodeAsk | null) => () => {
    openPanelTab(CHANGES_TAB);
    dispatchCodeCard(chatId, ask ? {type: 'ask', ask} : {type: 'tab', tab: 'changes'});
  };
  useChatActions(shownId, isCoding ? {changes: askCode(null), commit: askCode('commit'), push: askCode('push'), pr: askCode('pr'), review: askCode('review'), worktree: askCode('worktree')} : {});
  // The plan panel: the chat's to-do list and plan, beside it.
  useChatActions(shownId, {'plan-panel': () => openPanelTab(PLAN_TAB)});
  // The agent panel opened this coding chat here to do one of them, or to show its plan (`?action=`): done once, and the
  // address forgets it.
  const opening = useRef<ChatOpening>(undefined);
  useEffect(() => {
    if (opening.current === action) return;
    if (action && !isCoding && action !== 'plan-panel') {
      opening.current = undefined;
      return;
    }
    opening.current = action;
    if (!action) return;
    runChatAction({action, chatId: shownId});
    env.navigate(`/u/${env.accountId}/tasks/${encodeURIComponent(chatId)}`, 'replace');
  }, [action, chatId, env, isCoding, shownId]);
  const auxCode = useAuxCodeAgents(env, chat, chatId);
  const hasAuxCode = auxCode.length > 0;
  useEffect(() => void changePanel(state => withAuxCode(state, hasAuxCode)), [hasAuxCode]);
  const showAuxCode = () => changePanel({...withAuxCode(panel, true), active: AUX_CODE_TAB.key, isOpen: true});
  const files = useMemo(
    () => chatFileActions(appFiles(env), () => chatId, {open: openFile, reread: outputs.reread}),
    [env, chatId, openFile, outputs.reread],
  );
  // One source for the transcript's sub-agents and the Summary's, so neither reads their previews again on every draw.
  const subagents = useMemo(() => ({
    previews: async (sessionIds: readonly string[]) => ((await env.daemon.query('sessions.listPreviewItems', {accountId: Number(env.accountId), limit: Math.max(sessionIds.length, 1), order: 'desc', parent: 'all', sessionIds})) ?? []) as PreviewItem[],
    liveToolCalls: (sessionId: string) => env.daemon.query('sessions.liveToolCalls', {accountId: Number(env.accountId), sessionId}),
    // The side panel's Sub-agents, with this one chosen.
    open: (chosen: string) => changePanel(current => {
      const next = withTab(current.tabs, {key: SUBAGENTS_TAB.key, kind: 'subagents', chosen});
      return {...current, tabs: next.tabs.map(tab => (tab.kind === 'subagents' ? {...tab, chosen} : tab)), active: next.active, isOpen: true};
    }),
  }), [env]);
  const [compilePreview, setCompilePreview] = useState<ChatCompilePreview>();
  const [compilingOpen, setCompilingOpen] = useState(false);
  const sessionStatus = useSyncExternalStore(chat.session.subscribe, () => chat.session.get()?.status);
  // The Fast Action preview is of a chat at rest, read once for each last message it rests on: the reads a chat's opening
  // makes (its status arriving, earlier messages, the stream attaching) leave that message as it was, a run's messages are
  // not at rest until it ends, and a turn's start and finish marks are not messages of the conversation. So a chat that
  // opens reads it once, and each turn once more.
  const restingOn = useSyncExternalStore(chat.transcript.subscribe, () => {
    const {stream} = chat.transcript.get(), last = stream.messages.findLast(message => message.role !== 'turn-lifecycle');
    return stream.isStreaming || !last ? undefined : messageKey(last);
  });
  const previewOf = chatId && restingOn && sessionStatus !== 'running' && sessionStatus !== 'suspended' ? `${chatId}\u0000${restingOn}` : undefined;
  useEffect(() => {
    if (!previewOf || !chatId) {
      setCompilePreview(undefined);
      return;
    }
    let active = true;
    void env.daemon.query('playbooks.previewFromChat', {accountId: Number(env.accountId), sessionId: chatId, summaryOnly: true})
      .then(result => {
        if (active && result && typeof result === 'object') setCompilePreview(result as ChatCompilePreview);
      }, () => {
        if (active) setCompilePreview(undefined);
      });
    return () => { active = false; };
  }, [previewOf, chatId, env.accountId, env.daemon]);
  const summary = (
    <ChatSummary
      env={env}
      chat={chat}
      chatId={chatId}
      outputs={outputs}
      servers={codeStatus?.servers ?? []}
      auxCode={auxCode}
      subagents={subagents}
      codeStatus={codeStatus}
      onOpenFile={openFile}
      onOpenChanges={() => openPanelTab(CHANGES_TAB)}
      onOpenRepoFiles={() => openPanelTab(REPOSITORY_FILES_TAB)}
      onOpenTerminal={showTerminal}
      onOpenSimulator={() => openPanelTab(SIMULATOR_TAB)}
      onOpenSubagents={() => openPanelTab(SUBAGENTS_TAB)}
      onOpenAuxCode={showAuxCode}
      compilePreview={compilePreview}
      onCompilePlaybook={() => setCompilingOpen(true)}
    />
  );
  return (
    <ChatQoLContext value={qolServices}>
      <div ref={pageRef} className="app-chat-page" data-has-minimap="true" data-aside={panel.isOpen && panel.isExpanded ? 'expanded' : undefined}>
        <TimelineMinimap chat={chat} containerRef={pageRef} onJumpToTurn={jumpToTurn} />
        <ChatFrame
          chat={chat}
          frame="page" target={target}

          mentions={mentions}
          host={chatHost('page', {
            newChat: () => env.navigate(`/u/${env.accountId}/tasks/new${chat.session.get()?.projectId ? `?${new URLSearchParams({projectId: chat.session.get()!.projectId!})}` : ''}`),
            openChat: env.openChat,
            ...(env.pickFolder ? {pickFolder: env.pickFolder} : {}),
            headerMiddle: <Crumbs env={env} chat={chat} subject={codeStatus?.subject ?? null} compilePreview={compilePreview} />,
            statusPill: readAloud && !isSpeakingRowVisible ? <ReadAloudBar state={readAloud.state} onKeyDown={readAloud.handleKeyDown} /> : null,
            composerTop: <PageServers env={env} chat={chat} servers={codeStatus?.devServers ?? NO_SERVERS} />,
            compare: compareLink(env),
            openSettings: path => env.open(auxAddress(`/u/${env.accountId}/settings/${path}`)),
            settingsHref: path => auxAddress(`/u/${env.accountId}/settings/${path}`),
            files,
            auxCode: {agents: auxCode, showAll: showAuxCode},
            subagents,
            tabView: <AgentTabView chat={chat} entries={outputs.tabs} tabs={env.browserTabs} />,
            headerEnd: (
              <div className="chat-header-qol">
                <VisibilityToggle mode={visibilityMode} onSettings={() => qolServices.openSettings?.('developers?focusField=Tool+visibility')} />
                <SwarmStrip chat={chat} onOpenBoard={showSwarm} opensBeside />
                <AsideControls summary={summary} canvas={{count: canvasCount, isShown: isCanvasShown, onToggle: toggleCanvas}} isPanelOpen={panel.isOpen} onPanel={() => changePanel({...panel, isOpen: !panel.isOpen, isExpanded: false})} />
              </div>
            ),
          })}
        />
        <SelectionToolbar
          containerRef={pageRef}
          onCite={handleCite}
          onAskInSideChat={sel => openSideChat({passage: sel.text, ...(sel.turnKey ? {turnKey: sel.turnKey} : {}), autoSend: false})}
          onReadFromHere={sel => setReadAloudReq({text: sel.fullText, fromWordIndex: sel.fromWordIndex, ...(sel.turnKey ? {turnKey: sel.turnKey} : {}), ...(sel.runKey ? {runKey: sel.runKey} : {})})}
        />
        {hasMountedPanel && <Suspense fallback={panel.isOpen ? (
          <aside className="app-panel" data-pending data-expanded={panel.isExpanded || undefined} aria-label={t('Side panel')}>
            <div className="app-panel__strip"><Skeleton width="36%" height={13} /></div>
            <LoadingRows />
          </aside>
        ) : null}><SidePanel env={env} chat={chat} chatId={chatId} outputs={outputs} files={files} auxCode={auxCode} codeStatus={codeStatus} state={panel} canvasCount={canvasCount} sideChatSeeds={sideChatSeeds} onSeedConsumed={consumeSideChatSeed} onChange={changePanel} /></Suspense>}
        {isCoding && <CodeChatTools onOpenFile={openRepoFile} onOpenTerminal={showTerminal} />}
        {showsShortcuts ? <Suspense fallback={null}><ShortcutSheet isOpen onClose={() => setShowsShortcuts(false)} /></Suspense> : null}
        {compilingOpen && compilePreview?.draft ? (
          <CompilePlaybookDialog env={env} sessionId={chatId} preview={compilePreview} onClose={() => setCompilingOpen(false)} />
        ) : null}
      </div>
    </ChatQoLContext>
  );
}

/** `picksProject`: the address asked for the Project to be picked first (`?pick=project`, the Library's Projects view). */
export type NewChatProps = {env: AppEnv; projectId: string | null; picksProject?: boolean; githubTask?: GitHubDraft; diagnosticId?: string; deskId?: string};

export function NewChatPage(props: NewChatProps) {
  useEffect(() => void (document.title = t('New chat')), []);
  useChatTabIcon();
  return <NewChat {...props} />;
}

/** A new chat's page without the tab's title and icon: aux-app.html's draft, and New Tab's New chat section, which says
 * when it is in view (`isShown`, whose message field then takes the keyboard) and where a chat made goes (`onCreated`;
 * by default this page's address for it). */
export function NewChat({env, projectId, picksProject = false, githubTask, diagnosticId, deskId, isShown = true, onCreated, onChat}: NewChatProps & {isShown?: boolean; onCreated?: (chatId: string, made?: MadeChat) => void; onChat?(chat: Chat): void}) {
  const chat = useMemo(() => env.newChat(projectId, onCreated ?? (chatId => env.navigate(`/u/${env.accountId}/tasks/${encodeURIComponent(chatId)}`, 'replace')), toCompare(env, 'replace'), githubTask, diagnosticId, deskId), [projectId, githubTask, diagnosticId, deskId]);
  const mentions = useMemo(() => pageMentions(env.bridge, env.daemon, () => chat.session.get()?.id), [chat]);
  useEffect(() => {
    const browser = (globalThis as {chrome?: DeveloperBrowser}).chrome;
    if (!isShown || !browser?.runtime?.onMessage || !browser.tabs?.getCurrent) return;
    return listenForPick(chat, env.accountId, browser, developerFromHash());
  }, [chat, env.accountId, isShown]);
  useEffect(() => {
    onChat?.(chat);
    return () => chat.close();
  }, [chat]);
  const {projects, add} = useProjectChoices(env);
  const [creating, setCreating] = useState<string>();
  // Each request to pick the Project opens the menu once, then leaves the address: the same link, pressed again on
  // this open page, is then a change of address and asks again (the browser reuses the tab without a reload).
  const [opened, setOpened] = useState(0);
  useEffect(() => {
    if (!picksProject) return;
    chat.setIncognito(false);
    setOpened(count => count + 1);
    env.navigate(`/u/${env.accountId}/tasks/new${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`, 'replace');
  }, [picksProject]);
  const projectPicker = useMemo(() => ({opened, create: setCreating}), [opened]);
  const choices = useSyncExternalStore(chat.choices.subscribe, chat.choices.get);
  const worktree = githubTask?.pullRequest;
  const composerNote = worktree ? (choices.projectId
    ? t('Sending starts from the pull request’s head in a separate worktree.')
    : t('Choose a Project connected to this GitHub repository to send.')) : undefined;
  const newChatQol = useMemo((): ChatQoLServices => ({
    daemon: env.daemon,
    accountId: Number(env.accountId),
    openSettings: path => env.open(auxAddress(`/u/${env.accountId}/settings/${path}`)),
  }), [env]);
  return (
    <ChatQoLContext value={newChatQol}>
      <div className="app-chat-page">
        {creating !== undefined && <Suspense fallback={null}><ProjectDialog env={env} initialName={creating} onClose={() => setCreating(undefined)} onCreated={project => {
          add(project);
          chat.setProject(project.id);
        }} /></Suspense>}
        {worktree ? <Suspense fallback={null}><RelatedGitHubChats env={env} draft={githubTask!} projectId={choices.projectId} projects={projects}
          untouched={() => chat.composer.get().input.text === githubDraftText(githubTask!)} /></Suspense> : null}
        <ChatFrame chat={chat} frame="page" mentions={mentions} host={chatHost('new chat', {
          newChat() {},
          openSettings: path => env.open(auxAddress(`/u/${env.accountId}/settings/${path}`)),
          ...(env.pickFolder ? {pickFolder: env.pickFolder} : {}), projects, projectPicker, autoFocus: isShown,
          ...(worktree ? {composerNote, requiresProject: true} : {}),
        })} />
      </div>
    </ChatQoLContext>
  );
}
