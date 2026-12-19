import {ArrowLeftRight, ChevronDown, ChevronLeft, ChevronRight, Code2, Columns2, CornerDownLeft, File, FileDiff, Folder, ListTodo, Maximize2, Minimize2, MessageSquare, Network, Plus, Smartphone, SquareTerminal, Search, Globe, PanelsTopLeft, Shapes, Users, WrapText, X} from 'lucide-react';
import {lazy, Suspense, useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type Dispatch, type KeyboardEvent, type PointerEvent, type ReactNode, type SetStateAction} from 'react';
import {LoadingRows} from '../chat/LoadingRows.tsx';
import {VisualChatContext} from '../chat/visual/context.ts';
import {Markdown} from '../chat/view/Markdown.tsx';
import {ChatFrame} from '../chat/frame/ChatFrame.tsx';
import {chatHost} from '../chat/frame/hosts.ts';
import {Menu, useMenuClose} from '../chat/composer/view/Menus.tsx';
import type {Chat} from '../chat/session/store.ts';
import {Failed, Select} from '../settings/kit/Kit.tsx';
import {messageOf} from '../settings/toasts.ts';
import {PreviewServers} from '../chat/code/PreviewServers.tsx';
import {CodeCard} from '../chat/code/CodeCard.tsx';
import {useCodeHost} from '../chat/code/parts.tsx';
import {useCode} from '../chat/code/data.ts';
import {rowWords} from '../newtab/omnibox/match.ts';
import {fuzzyFiles, codeError, type CodeStatus} from '../chat/code/code.ts';
import {RepositoryFiles} from '../chat/code/QuickOpen.tsx';
import {SimulatorPanel} from '../chat/code/SimulatorPanel.tsx';
import {TerminalPanel} from '../chat/code/Terminal.tsx';
import type {FileActions} from '../chat/view/changed-files.ts';
import {FileMark} from '../kit/FileMark.tsx';
import {SourcePreview} from '../chat/view/CodeViews.tsx';
import {setCodeWrap, useCodeWrap} from '../chat/code/hooks.ts';
import {OpenWith} from '../chat/view/FileMenu.tsx';
import type {AuxCodeAgent} from '../chat/view/aux-code.ts';
import {AuxCodeTab} from './AuxCodeTab.tsx';
import {PlanPanel} from '../chat/plan/PlanPanel.tsx';
import {activityLine, useLiveToolCalls} from '../chat/view/live-activity.ts';
import {WorkspaceBrowser, type WorkspaceBrowserEvent} from './WorkspaceBrowser.tsx';
import {useWorkspaceSuggestions, workspaceDestination, type WorkspaceDestination, type WorkspaceOmnibox} from './workspace-search.ts';
import {browserTab, CANVAS_TAB, CHAT_FILES_TAB, CHANGES_TAB, fileTab, fileTree, panelWidth, PANEL, PLAN_TAB, reconcileSplit, REPOSITORY_FILES_TAB, secondaryTabOf, setSecondaryTab, sideChatTab, SIMULATOR_TAB, SUBAGENTS_TAB, swapSplitPanes, SWARM_TAB, TERMINAL_TAB, subagentGroups, toggleSplitPane, withoutTab, withPrimary, withTab, type ChildChat, type FileNode, type PanelTab} from './aside.ts';
import {appFiles, chatFileActions} from './chat-files.ts';
import {UNDER_WAY_MS, useChatProgress} from './chat-progress.ts';
import type {AppEnv} from './env.ts';
import {MenuShortcut, menuShortcutAttrs} from '../kit/menu-keys.ts';
import {moveBetweenTabs} from '../kit/tabs.ts';
import {t} from '../strings/t.ts';
import {SwarmPanel} from '../swarm/SwarmPage.tsx';
import {useChatSwarm} from '../swarm/use-swarm.ts';
import {Keycaps} from '../kit/Keycaps.tsx';
import {chordKeys, type Key} from '../kit/shortcut.ts';
import {useTooltip} from '../kit/Tooltip.tsx';
import {pageMentions} from '../chat/composer/mentions.ts';
import {chatReference} from '../chat/composer/references.ts';
import type {SideChatSeed} from '../chat/composer/qol-context.ts';
import {useKeymap} from '../chat/keys/use-keymap.ts';
import {AsideControls, CLOSED_PANEL, useChatOutputs, type Outputs, type PanelState} from './chat-aside-shell.tsx';

export {AsideControls, CLOSED_PANEL, useChatOutputs, type Outputs, type PanelState};

const GROUP_WORDS = {Active: t('Active'), Complete: t('Complete'), Failed: t('Failed')} as const;

function FileTree({nodes, onOpen}: {nodes: FileNode[]; onOpen(path: string): void}) {
  return (
    <ul className="app-tree" role="tree">
      {nodes.map(node => (
        <FileRow key={node.path} node={node} onOpen={onOpen} />
      ))}
    </ul>
  );
}

function FileRow({node, onOpen}: {node: FileNode; onOpen(path: string): void}) {
  const [isOpen, setOpen] = useState(true);
  if (!node.children)
    return (
      <li role="treeitem" aria-selected={false}>
        <button type="button" className="app-tree__row" onClick={() => onOpen(node.path)}>
          <FileMark path={node.path} size={18} />
          <span>{node.name}</span>
        </button>
      </li>
    );
  return (
    <li role="treeitem" aria-expanded={isOpen} aria-selected={false}>
      <button type="button" className="app-tree__row" onClick={() => setOpen(!isOpen)}>
        {isOpen ? <ChevronDown size={14} strokeWidth={1.75} aria-hidden /> : <ChevronRight size={14} strokeWidth={1.75} aria-hidden />}
        <Folder size={14} strokeWidth={1.75} aria-hidden />
        <span>{node.name}</span>
      </button>
      {isOpen ? (
        <ul role="group">
          {node.children.map(child => (
            <FileRow key={child.path} node={child} onOpen={onOpen} />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

// ---- The side panel (4.4)

const PANEL_TAB_LABELS = {
  browser: {label: t('New tab'), icon: PanelsTopLeft},
  'side-chat': {label: t('Side chat'), icon: MessageSquare},
  'subagents': {label: t('Sub-agents'), icon: Users},
  swarm: {label: t('Swarm'), icon: Network},
  'aux-code': {label: t('Aux Code'), icon: Code2},
  preview: {label: t('Preview'), icon: Smartphone},
  servers: {label: t('Servers'), icon: Globe},
  terminal: {label: t('Terminal'), icon: SquareTerminal},
  simulator: {label: t('iOS Simulator'), icon: Smartphone},
  changes: {label: t('Changes'), icon: FileDiff},
  'chat-files': {label: t('Files'), icon: Folder},
  'repository-files': {label: t('Files'), icon: Folder},
  plan: {label: t('Plan'), icon: ListTodo},
  canvas: {label: t('Canvas'), icon: Shapes},
} as const;

/** The split (4.4): two panes need the panel this wide, and splitting widens it to `wanted` where the window has room.
 * The first pane takes `least` to `most` of the width. */
const SPLIT = {fits: 580, wanted: 720, least: 0.25, most: 0.75, step: 0.05} as const;
const clampSplit = (ratio: number) => Math.min(SPLIT.most, Math.max(SPLIT.least, ratio));

/** One of the panel home's tools: its name, and where it has keys, the kit's tooltip naming it with them. */
function ToolButton({label, keys, onOpen, children}: {label: string; keys: readonly Key[] | undefined; onOpen(): void; children: ReactNode}) {
  const tooltip = useTooltip(keys ? <>{label}<Keycaps keys={keys} hasTip={false} /></> : undefined);
  return (
    <>
      <button type="button" onClick={onOpen} {...tooltip.trigger}>{children}{label}</button>
      {tooltip.tip}
    </>
  );
}

export function SidePanel({env, chat, chatId, outputs, files, auxCode, codeStatus, state, canvasCount = 0, sideChatSeeds, onSeedConsumed, onChange}: {env: AppEnv; chat: Chat; chatId: string; outputs: Outputs; files: FileActions; auxCode: readonly AuxCodeAgent[]; codeStatus: CodeStatus | undefined; state: PanelState; canvasCount?: number; sideChatSeeds?: Readonly<Record<string, SideChatSeed>>; onSeedConsumed?(tabKey: string): void; onChange: Dispatch<SetStateAction<PanelState>>}) {
  // The terminal's keys as the person set them (chat/keys/keymap.ts); none when they cleared them.
  const terminalChord = useKeymap(env.daemon).get('terminal') || undefined;
  const self = useRef<HTMLElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const [splitRatio, setSplitRatio] = useState(0.5);
  const [pageTitles, setPageTitles] = useState<Record<string, string>>({});
  const [fullscreen, setFullscreen] = useState<string>();
  const panelId = useId();
  const tabId = (key: string) => `${panelId}-${encodeURIComponent(key)}`;
  const focusTab = (key: string | undefined) => requestAnimationFrame(() => {
    if (key) document.getElementById(tabId(key))?.focus();
    else (self.current?.querySelector<HTMLElement>('.app-panel__home input') ?? self.current?.querySelector<HTMLElement>('.app-panel__new'))?.focus();
  });
  const isAgentBusy = useSyncExternalStore(chat.session.subscribe, () => {
    const status = chat.session.get()?.status;
    return status === 'running' || status === 'suspended';
  });
  const isRepository = !!codeStatus?.repo;
  const hasProject = useSyncExternalStore(chat.session.subscribe, () => !!chat.session.get()?.projectId);
  const reviewsProject = useSyncExternalStore(chat.session.subscribe, () => {
    const session = chat.session.get();
    return !!session?.projectId && !session.incognito;
  });
  const isInSwarm = useChatSwarm(chat.swarm(), chatId, useSyncExternalStore(chat.swarmStarted.subscribe, chat.swarmStarted.get)) !== undefined;
  const tools = [
    TERMINAL_TAB,
    ...(isRepository || reviewsProject || codeStatus?.missing || codeStatus?.runs?.length ? [CHANGES_TAB] : []),
    isRepository ? REPOSITORY_FILES_TAB : CHAT_FILES_TAB,
    ...(isRepository || hasProject ? [SIMULATOR_TAB] : []),
    ...(isInSwarm ? [SWARM_TAB] : []),
    PLAN_TAB,
    ...(canvasCount > 0 ? [CANVAS_TAB] : []),
  ];
  const [wanted, setWanted] = useState<number>(PANEL.width);
  // The room is the chat page's, which the chats sidebar does not share.
  const [room, setRoom] = useState(() => window.innerWidth);
  useLayoutEffect(() => {
    if (!state.isOpen) return;
    const page = self.current!.parentElement!;
    const measure = () => setRoom(page.clientWidth);
    measure();
    const watcher = new ResizeObserver(measure);
    watcher.observe(page);
    const nativeFocus = document.activeElement;
    if (nativeFocus?.classList.contains('app-aside-controls__panel')) {
      const initial = state.tabs.find(tab => tab.key === state.active);
      if (initial?.kind !== 'terminal' && initial?.kind !== 'repository-files') focusTab(state.active);
    }
    return () => watcher.disconnect();
  }, [state.isOpen]);
  const width = panelWidth(wanted, room);
  const open = (tab: PanelTab) => {
    const opened = withTab(state.tabs, tab);
    onChange(withPrimary({...state, tabs: opened.tabs, isOpen: true}, opened.active));
    if (tab.kind !== 'terminal' && tab.kind !== 'repository-files' && tab.kind !== 'browser') focusTab(tab.key);
  };
  const closeInView = (key: string) => {
    if (state.active === key && state.isOpen) focusTab(withoutTab(state.tabs, key, state.active).active);
    onChange(current => reconcileSplit({...current, ...withoutTab(current.tabs, key, current.active)}));
    setPageTitles(titles => {
      const next = {...titles};
      delete next[key];
      return next;
    });
  };
  const onBrowserEvent = useEffectEvent(({id, action}: WorkspaceBrowserEvent) => {
    const key = `browser:${id}`;
    if (!state.tabs.some(tab => tab.key === key)) return;
    if (action === 'closed') closeInView(key);
    if (action === 'enterFullscreen') setFullscreen(key);
    if (action === 'exitFullscreen' || action === 'closed') setFullscreen(current => current === key ? undefined : current);
  });
  useEffect(() => {
    const unsubscribe = env.subscribeWorkspaceBrowser?.(onBrowserEvent);
    return () => unsubscribe?.();
  }, [env.subscribeWorkspaceBrowser]);
  const close = async (key: string) => {
    const tab = state.tabs.find(each => each.key === key);
    if (tab?.kind !== 'browser') return closeInView(key);
    try {
      const reply = await env.workspaceBrowser(tab.id, 'close');
      if (!reply.closing) closeInView(key);
    } catch (failure) {
      env.toaster.show({kind: 'error', title: messageOf(failure) || t('The workspace tab could not close.')});
    }
  };
  const moveTab = (event: KeyboardEvent<HTMLDivElement>) => moveBetweenTabs(event, state.tabs.map(tab => tab.key), state.active, key => onChange(withPrimary(state, key)));
  const active = state.tabs.find(tab => tab.key === state.active);
  const isFullscreen = active?.kind === 'browser' && active.key === fullscreen;
  const isExpanded = state.isExpanded || isFullscreen;
  // Too narrow for two panes, the panel shows the first alone and keeps the second's tab for when it widens.
  const secondary = secondaryTabOf(state);
  const isTwoPane = !!secondary && !isFullscreen && (isExpanded || width >= SPLIT.fits);
  const paneOf = (key: string) => key === active?.key ? 'primary' : isTwoPane && key === secondary.key ? 'secondary' : undefined;
  const toggleSplit = () => {
    if (isTwoPane) return onChange(toggleSplitPane(state));
    const next = secondary ? state : toggleSplitPane(state);
    const widened = panelWidth(SPLIT.wanted, room);
    if (!isExpanded && width < SPLIT.wanted) setWanted(widened);
    onChange(!isExpanded && widened < SPLIT.fits ? {...next, isExpanded: true} : next);
  };
  const dragSplit = (event: PointerEvent<HTMLDivElement>) => {
    if (event.buttons !== 1 || !body.current) return;
    const bounds = body.current.getBoundingClientRect();
    if (!bounds.width) return;
    const from = getComputedStyle(body.current).direction === 'rtl' ? bounds.right - event.clientX : event.clientX - bounds.left;
    setSplitRatio(clampSplit(from / bounds.width));
  };
  const resizeSplit = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const direction = getComputedStyle(event.currentTarget).direction === 'rtl' ? -1 : 1;
    setSplitRatio(ratio => clampSplit(ratio + (event.key === 'ArrowLeft' ? -SPLIT.step : SPLIT.step) * direction));
  };
  const sideChatId = active?.kind === 'side-chat' ? active.chatId : undefined;
  const isIncognito = useSyncExternalStore(chat.session.subscribe, () => chat.session.get()?.incognito === true);
  const drag = (event: PointerEvent<HTMLDivElement>) => {
    if (event.buttons !== 1 || !self.current) return;
    const bounds = self.current.getBoundingClientRect();
    setWanted(panelWidth(getComputedStyle(self.current).direction === 'rtl' ? event.clientX - bounds.left : bounds.right - event.clientX, room));
  };
  const titleOf = (tab: PanelTab) => tab.kind === 'file' ? tab.path.split('/').at(-1)! : (tab.kind === 'browser' && pageTitles[tab.key]) || PANEL_TAB_LABELS[tab.kind].label;
  const resize = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const direction = getComputedStyle(event.currentTarget).direction === 'rtl' ? -1 : 1;
    setWanted(panelWidth(width + (event.key === 'ArrowLeft' ? 24 : -24) * direction, room));
  };
  const [isClosing, setClosing] = useState(false);
  const [wasOpen, setWasOpen] = useState(state.isOpen);
  if (wasOpen !== state.isOpen) {
    setWasOpen(state.isOpen);
    setClosing(!state.isOpen);
  }
  useLayoutEffect(() => {
    if (!isClosing) return;
    let current = true;
    void Promise.all((self.current?.getAnimations?.() ?? []).map(animation => animation.finished)).finally(() => current && setClosing(false));
    return () => void (current = false);
  }, [isClosing]);
  const isShown = state.isOpen || isClosing;
  const collapse = () => {
    onChange({...state, isOpen: false, isExpanded: false});
    requestAnimationFrame(() => document.querySelector<HTMLElement>('.app-aside-controls__panel')?.focus());
  };
  const home = (
    <div className="app-panel__home">
      <PanelSearch paths={outputs.files} isRepository={isRepository} onOpen={open} omnibox={env.workspaceOmnibox} onAddress={target => open(browserTab(crypto.randomUUID(), target))} />
      <h3>{t('Open')}</h3>
      <div className="app-panel__tools">
        {tools.map(tab => {
          const {label, icon: Icon} = PANEL_TAB_LABELS[tab.kind];
          return <ToolButton key={tab.key} label={label} keys={tab.kind === 'terminal' && terminalChord ? chordKeys(terminalChord) : undefined} onOpen={() => open(tab)}><Icon size={17} aria-hidden /></ToolButton>;
        })}
        <button type="button" onClick={() => open(browserTab(crypto.randomUUID()))}><PanelsTopLeft size={17} aria-hidden />{t('New tab')}</button>
        <button type="button" onClick={() => open(sideChatTab(crypto.randomUUID()))}><MessageSquare size={17} aria-hidden />{t('New side chat')}</button>
      </div>
    </div>
  );
  /** A tab drawn only while shown (the kept ones are above): what it shows in whichever pane holds it. */
  const lightPaneOf = (tab: PanelTab): ReactNode => {
    switch (tab.kind) {
      case 'chat-files':
        return (
          <div className="app-panel__file-list">
            {outputs.files.length ? <FileTree nodes={fileTree(outputs.files).flatMap(node => node.path === 'artifacts' && node.children ? node.children : [node])} onOpen={path => open(fileTab(path))} /> : <p>{t('No files yet')}</p>}
          </div>
        );
      case 'simulator':
        return <SimulatorPanel key={tab.deviceId ?? chatId} {...(tab.deviceId ? {deviceId: tab.deviceId} : {})} />;
      case 'repository-files':
        return isRepository ? <RepositoryFiles path={tab.path} onOpenFile={path => onChange(current => ({
          ...current,
          tabs: current.tabs.map(each => each.key === tab.key ? {...REPOSITORY_FILES_TAB, ...(path ? {path} : {})} : each),
        }))} /> : home;
      case 'file':
        return <FilePreview key={tab.key} env={env} chatId={chatId} path={tab.path} files={files} />;
      case 'aux-code':
        return <AuxCodeTab env={env} chat={chat} agents={auxCode} />;
      case 'swarm':
        return <SwarmPanel env={env} chat={chat} chatId={chatId} />;
      case 'plan':
        return <PlanPanel chat={chat} />;
      case 'subagents':
        return <Subagents key={tab.key} env={env} chat={chat} chatId={chatId} chosen={tab.chosen} onChoose={chosen => onChange(current => ({...current, tabs: current.tabs.map(each => (each.key === tab.key ? {...tab, chosen} : each))}))} />;
      default:
        return null;
    }
  };
  const primaryLight = !isShown ? null : active ? lightPaneOf(active) : home;
  const secondaryLight = isTwoPane ? lightPaneOf(secondary) : null;
  return (
    <aside ref={self} className="app-panel" hidden={!isShown} data-closing={isClosing || undefined} data-fullscreen={isFullscreen || undefined} data-expanded={isExpanded || undefined} style={isExpanded ? undefined : {'--aux-app-panel-width': `${width}px`} as CSSProperties} aria-label={t('Side panel')}>
      {isShown && !isExpanded ? <div className="app-panel__grip" role="separator" aria-orientation="vertical" aria-label={t('Resize side panel')} tabIndex={0} aria-valuenow={width} aria-valuemin={PANEL.least} aria-valuemax={panelWidth(Infinity, room)} onKeyDown={resize} onPointerDown={event => event.currentTarget.setPointerCapture(event.pointerId)} onPointerMove={drag} /> : null}
      {isShown && !isFullscreen && <div className="app-panel__strip">
        <div className="app-panel__tabs" role="tablist" aria-label={t('Side panel')} onKeyDown={moveTab}>
          {state.tabs.map(tab => {
            const Icon = tab.kind === 'file' ? File : PANEL_TAB_LABELS[tab.kind].icon;
            return (
              <div key={tab.key} className="app-panel__tab" data-active={tab.key === state.active || undefined} data-secondary={paneOf(tab.key) === 'secondary' || undefined}>
                <button type="button" role="tab" id={tabId(tab.key)} aria-controls={panelId} tabIndex={tab.key === (state.active ?? state.tabs[0]?.key) ? 0 : -1} aria-selected={tab.key === state.active} className="app-panel__tab-button" onClick={() => onChange(withPrimary(state, tab.key))}>
                  <Icon size={16} strokeWidth={1.75} aria-hidden />
                  <span className="app-panel__tab-title">{titleOf(tab)}</span>
                </button>
                { }
                {tab.kind === 'aux-code' ? null : (
                  <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs" aria-label={t('Close {1}', titleOf(tab))} onClick={() => void close(tab.key)}>
                    <X size={14} strokeWidth={1.75} aria-hidden />
                  </button>
                )}
              </div>
            );
          })}
        </div>
        <div className="app-panel__controls">
          {sideChatId && !isIncognito ? <AddToChat env={env} chat={chat} sideChatId={sideChatId} /> : null}
          {state.tabs.length >= 2 && !isFullscreen ? (
            <button type="button" className="kit-button kit-button--ghost kit-button--icon app-panel__split" aria-label={isTwoPane ? t('Single pane') : t('Split view')} title={isTwoPane ? t('Single pane') : t('Split view')} aria-pressed={isTwoPane} onClick={toggleSplit}>
              <Columns2 size={16} strokeWidth={1.75} aria-hidden />
            </button>
          ) : null}
          <Menu label={t('New tab')} icon={Plus} title={t('New tab')} iconSize={20} isIconOnly width={200} triggerClassName="kit-button kit-button--ghost kit-button--icon app-panel__new">
            <AddTabItems tabs={[...tools, ...(!isRepository && !hasProject ? [SIMULATOR_TAB] : []), SUBAGENTS_TAB, ...(canvasCount > 0 ? [] : [CANVAS_TAB])]} onOpen={open} />
          </Menu>
          <button type="button" className="kit-button kit-button--ghost kit-button--icon app-panel__expand" aria-label={state.isExpanded ? t('Restore side panel') : t('Expand side panel')} title={state.isExpanded ? t('Restore side panel') : t('Expand side panel')} onClick={() => onChange({...state, isExpanded: !state.isExpanded})}>
            {state.isExpanded ? <Minimize2 size={16} strokeWidth={1.75} aria-hidden /> : <Maximize2 size={16} strokeWidth={1.75} aria-hidden />}
          </button>
          <button type="button" className="kit-button kit-button--ghost kit-button--icon" aria-label={t('Collapse side panel')} title={t('Collapse side panel')} onClick={collapse}>
            <ChevronRight size={22} strokeWidth={1.75} aria-hidden />
          </button>
        </div>
      </div>}
      <div ref={body} className="app-panel__body" id={panelId} role={active && !isFullscreen ? 'tabpanel' : undefined} aria-labelledby={active && !isFullscreen ? tabId(active.key) : undefined}
        data-split={isTwoPane || undefined} style={isTwoPane ? {'--aux-split-primary': `${splitRatio}fr`, '--aux-split-secondary': `${1 - splitRatio}fr`} as CSSProperties : undefined}>
        {state.tabs.map(tab => {
          if (tab.kind !== 'browser') return null;
          const pane = state.isOpen ? paneOf(tab.key) : undefined;
          return (
            <div key={tab.key} className="app-panel__pane" data-pane={pane} hidden={!pane}>
              <WorkspaceBrowser id={tab.id} initial={tab.initial} command={env.workspaceBrowser}
                subscribe={env.subscribeWorkspaceBrowser} omnibox={env.workspaceOmnibox} isActive={pane !== undefined}
                isFullscreen={isFullscreen && active?.key === tab.key}
                onFullscreen={enabled => setFullscreen(current => enabled ? tab.key : current === tab.key ? undefined : current)}
                onTitle={title => setPageTitles(titles => (titles[tab.key] ?? '') === title ? titles : {...titles, [tab.key]: title})} />
            </div>
          );
        })}
        {state.tabs.map(tab => {
          const pane = state.isOpen ? paneOf(tab.key) : undefined;
          const isTabVisible = pane !== undefined;
          let content: ReactNode;
          switch (tab.kind) {
            case 'terminal':
              content = <TerminalPanel isVisible={isTabVisible} shouldFocus={state.isOpen && active?.key === tab.key} folder={codeStatus?.cwd} label={codeStatus?.worktree ? codeStatus.branch : codeStatus?.cwd?.split('/').at(-1)} />;
              break;
            case 'changes':
              content = <CodeCard isEnabled={isTabVisible} isAgentBusy={isAgentBusy} onOpenFile={path => open({...REPOSITORY_FILES_TAB, path})} />;
              break;
            case 'side-chat':
              content = <SideChat
                env={env}
                parent={chat}
                chatId={tab.chatId}
                seed={sideChatSeeds?.[tab.key]}
                onSeedConsumed={() => onSeedConsumed?.(tab.key)}
                onCreated={id => onChange(current => ({...current, tabs: current.tabs.map(each => each.key === tab.key ? {...tab, chatId: id} : each)}))}
                onFinished={outputs.reread}
              />;
              break;
            case 'canvas':
              content = <Suspense fallback={<LoadingRows kind="source" />}><CanvasPanel env={env} chat={chat} chatId={chatId} isVisible={isTabVisible} artifactId={tab.artifactId} /></Suspense>;
              break;
            case 'preview':
            case 'servers':
              content = <section className="code-card" aria-label={PANEL_TAB_LABELS[tab.kind].label}>
                <div className="code-panel">
                  <PreviewServers servers={codeStatus?.servers ?? []} devServers={codeStatus?.devServers} source={tab} isRemote={Boolean(codeStatus?.host)} />
                </div>
              </section>;
              break;
            default:
              return null;
          }
          return <div key={tab.key} className="app-panel__pane" data-pane={pane} hidden={!isTabVisible}>{content}</div>;
        })}
        {isTwoPane ? (
          <>
            {primaryLight ? <div className="app-panel__pane" data-pane="primary" data-light>{primaryLight}</div> : null}
            <div className="app-panel__split-grip" role="separator" aria-orientation="vertical" aria-label={t('Resize split')} tabIndex={0}
              aria-valuenow={Math.round(splitRatio * 100)} aria-valuemin={SPLIT.least * 100} aria-valuemax={SPLIT.most * 100}
              onKeyDown={resizeSplit} onPointerDown={event => event.currentTarget.setPointerCapture(event.pointerId)} onPointerMove={dragSplit} />
            <div className="app-panel__split-head">
              <Select isSmall label={t('Second pane')} value={secondary.key} onChange={key => onChange(current => setSecondaryTab(current, key))}
                options={state.tabs.filter(tab => tab.key !== active?.key).map(tab => ({value: tab.key, label: titleOf(tab), icon: tab.kind === 'file' ? File : PANEL_TAB_LABELS[tab.kind].icon}))} />
              <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" aria-label={t('Swap panes')} title={t('Swap panes')} onClick={() => onChange(current => swapSplitPanes(current))}>
                <ArrowLeftRight size={14} strokeWidth={1.75} aria-hidden />
              </button>
              <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" aria-label={t('Close split')} title={t('Close split')} onClick={() => onChange(current => ({...current, secondary: undefined}))}>
                <X size={14} strokeWidth={1.75} aria-hidden />
              </button>
            </div>
            {secondaryLight ? <div className="app-panel__pane" data-pane="secondary" data-light>{secondaryLight}</div> : null}
          </>
        ) : primaryLight}
      </div>
    </aside>
  );
}

function PanelSearch({paths, isRepository, omnibox, onOpen, onAddress}: {paths: string[]; isRepository: boolean; omnibox: WorkspaceOmnibox | undefined; onOpen(tab: PanelTab): void; onAddress(destination: WorkspaceDestination): void}) {
  const host = useCodeHost();
  const [text, setText] = useState('');
  const [isFocused, setFocused] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const query = text.trim();
  const repo = useCode<{files: string[]}>(host.api, host.sessionId, 'files', {}, {enabled: isRepository && !!query, staleTime: 5000});
  const matches = useMemo(() => query ? fuzzyFiles([...new Set([...paths, ...(repo.data?.files ?? [])])], query, 8) : [], [query, paths, repo.data]);
  const web = workspaceDestination(query);
  const suggestions = useWorkspaceSuggestions(omnibox, query, isFocused).filter(({url, match}) => {
    if (!web) return true;
    if ('url' in web) return url !== URL.parse(web.url)?.href;
    return !match.isSearchType || (match.fillIntoEdit || rowWords(match)[0]).trim().toLowerCase() !== query.toLowerCase();
  });
  const openFile = (path: string) => onOpen(paths.includes(path) ? fileTab(path) : {...REPOSITORY_FILES_TAB, path});
  const label = t('Search files or the web');
  return (
    <div className="app-panel__search" onFocus={() => setFocused(true)} onBlur={event => {
      if (!event.relatedTarget || !event.currentTarget.contains(event.relatedTarget)) setFocused(false);
    }}>
      <form role="search" onSubmit={event => {
        event.preventDefault();
        if (matches[0]) openFile(matches[0]);
        else if (web) onAddress(web);
      }}>
        <Search size={16} aria-hidden />
        <input ref={search} type="search" aria-label={label} placeholder={label} value={text} onChange={event => setText(event.target.value)} onKeyDown={event => {
          if (event.key === 'Escape' && text && !event.nativeEvent.isComposing) {event.stopPropagation(); setText('');}
        }} />
        <div className="app-panel__search-actions" aria-hidden={!text}>
          <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs" aria-label={t('Clear')} disabled={!text}
            onClick={() => {search.current?.focus(); setText('');}}><X size={14} aria-hidden /></button>
          <button type="submit" className="kit-button kit-button--ghost kit-button--icon-xs" aria-label={t('Open')} disabled={!matches.length && !web}><CornerDownLeft size={15} aria-hidden /></button>
        </div>
      </form>
      {query && <div className="app-panel__matches">
        {matches.map(path => <button type="button" key={path} title={path} onClick={() => openFile(path)}><FileMark path={path} size={16} /><span dir="ltr">{path}</span></button>)}
        {web && <button type="button" onClick={() => onAddress(web)}>{'url' in web
          ? <><Globe size={16} aria-hidden /><span dir="ltr">{web.url}</span></>
          : <><Search size={16} aria-hidden /><span>{t('Search the web for {1}', web.query)}</span></>}</button>}
        {suggestions.map(({url, match}) => <button type="button" key={url} onClick={() => onAddress({url})}>
          {match.isSearchType ? <Search size={16} aria-hidden /> : <Globe size={16} aria-hidden />}<span>{rowWords(match)[0] || url}</span>
        </button>)}
        {repo.error ? <p role="status">{codeError(repo.error)}</p> : !matches.length && !web && (
          isRepository && !repo.data ? <LoadingRows /> : <p role="status">{t('No files match.')}</p>
        )}
      </div>}
    </div>
  );
}

const PANEL_TAB_SHORTCUTS: Readonly<Record<keyof typeof PANEL_TAB_LABELS, string>> = {
  'side-chat': 's',
  browser: 'n',
  preview: 'v',
  servers: 'r',
  terminal: 't',
  changes: 'c',
  'chat-files': 'f',
  'repository-files': 'f',
  simulator: 'i',
  swarm: 'w',
  plan: 'p',
  subagents: 'a',
  'aux-code': 'x',
  canvas: 'k',
};

function AddTabItems({tabs, onOpen}: {tabs: (typeof CHAT_FILES_TAB | typeof CHANGES_TAB | typeof TERMINAL_TAB | typeof REPOSITORY_FILES_TAB | typeof SIMULATOR_TAB | typeof SUBAGENTS_TAB | typeof SWARM_TAB | typeof PLAN_TAB | typeof CANVAS_TAB)[]; onOpen(tab: PanelTab): void}) {
  const close = useMenuClose();
  const choices = [sideChatTab(''), browserTab(''), ...tabs] as const;
  return choices.map(tab => {
    const {label, icon: Icon} = PANEL_TAB_LABELS[tab.kind];
    const shortcut = PANEL_TAB_SHORTCUTS[tab.kind];
    return (
      <button key={tab.key} type="button" role="menuitem" className="kit-menu__item" {...menuShortcutAttrs(shortcut)} onClick={() => (close(), onOpen(tab.kind === 'side-chat' ? sideChatTab(crypto.randomUUID()) : tab.kind === 'browser' ? browserTab(crypto.randomUUID()) : tab))}>
        <Icon size={16} strokeWidth={1.75} aria-hidden />
        {tab.kind === 'side-chat' ? t('New side chat') : label}
        <MenuShortcut shortcutKey={shortcut} />
      </button>
    );
  });
}

/* See THIRD_PARTY.md for applicable source credits. */
function AddToChat({env, chat, sideChatId}: {env: AppEnv; chat: Chat; sideChatId: string}) {
  const reference = chatReference(sideChatId, '');
  const isAdded = useSyncExternalStore(chat.composer.subscribe, () => chat.composer.get().attachments.some(attachment => attachment.id === reference.id));
  const [isAdding, setAdding] = useState(false);
  const add = async () => {
    setAdding(true);
    try {
      const side = (await env.daemon.query('sessions.get', {accountId: Number(env.accountId), sessionId: sideChatId})) as {title?: string} | undefined;
      if (!chat.composer.get().attachments.some(attachment => attachment.id === reference.id)) await chat.attach(chatReference(sideChatId, side?.title ?? ''));
    } catch (failure) {
      env.toaster.show({kind: 'error', title: messageOf(failure) || t('The side chat could not be added.')});
    } finally {
      setAdding(false);
    }
  };
  return (
    <button type="button" className="kit-button kit-button--ghost kit-button--sm" title={isAdded ? t('In this chat’s next message') : t('Add this side chat to this chat’s next message')} disabled={isAdded || isAdding} onClick={() => void add()}>
      <CornerDownLeft size={14} strokeWidth={1.75} aria-hidden />
      {t('Add to chat')}
    </button>
  );
}

/** A chat inside the side panel has its own folder: its files open on this Mac, since the panel's file tabs read the page's chat. */
const sideFiles = (env: AppEnv, chat: Chat) => chatFileActions(appFiles(env), () => chat.session.get()?.id ?? '');

/** A separate chat started from this one: the same Project, model and access, and its own composer.
 * When launched via the Passage Selection Toolbar ("Ask in side chat") or `/btw <question>`, it is
 * seeded with the parent context and cited passage while the main chat's turn continues running. */
function SideChat({env, parent, chatId, seed, onSeedConsumed, onCreated, onFinished}: {env: AppEnv; parent: Chat; chatId: string | undefined; seed?: SideChatSeed | undefined; onSeedConsumed?(): void; onCreated(id: string): void; onFinished(): void}) {
  const chat = useMemo(() => {
    if (chatId) return env.openedChat(chatId);
    const fresh = env.newSideChat(parent.session.get()?.id ?? '', parent.session.get()?.projectId ?? null, onCreated);
    const from = parent.session.get();
    if (from?.model) fresh.setModel(from.model);
    if (from?.permissionMode) void fresh.setAccess(from.permissionMode, from.runtimeConfig?.finalConfirm ?? true, false);
    return fresh;
  }, [chatId]);
  const appliedSeed = useRef(false);
  useEffect(() => {
    if (!seed || appliedSeed.current || chatId) return;
    appliedSeed.current = true;
    const parentSession = parent.session.get();
    if (parentSession && !parentSession.incognito) {
      const ref = chatReference(parentSession.id, parentSession.title ?? '');
      if (!chat.composer.get().attachments.some(a => a.id === ref.id)) {
        void chat.attach(ref);
      }
    }
    if (seed.passage) {
      void chat.attach({
        id: `cite:${crypto.randomUUID()}`,
        type: 'selection',
        sourceKind: 'chat',
        selectionKind: 'text',
        name: seed.passage.slice(0, 72),
        text: seed.passage,
        ...(seed.turnKey ? {turnKey: seed.turnKey} : {}),
      });
    }
    const question = seed.question?.trim() ?? '';
    if (question) {
      chat.typed(question);
      if (seed.autoSend) {
        queueMicrotask(() => void chat.send(false));
      }
    }
    onSeedConsumed?.();
  }, [chat, chatId, onSeedConsumed, parent, seed]);
  const mentions = useMemo(() => pageMentions(env.bridge, env.daemon, () => chat.session.get()?.id), [chat]);
  const files = useMemo(() => sideFiles(env, chat), [env, chat]);
  useEffect(() => () => chat.close(), [chat]);
  // Finishing a run refreshes the main chat's files.
  const status = useSyncExternalStore(chat.session.subscribe, () => chat.session.get()?.status);
  const last = useRef(status);
  useEffect(() => {
    if (last.current === 'running' && status !== 'running') onFinished();
    last.current = status;
  }, [status]);
  return <ChatFrame chat={chat} frame="side" mentions={mentions} host={chatHost('side', {newChat() {}, files, autoFocus: Boolean(seed && !seed.autoSend), openSwarm: swarmId => env.navigate(`/u/${env.accountId}/swarm/${encodeURIComponent(swarmId)}`)})} />;
}

/** The chat's sub-agents, grouped; one chosen shows its transcript with a composer for a follow-up. The list is read when
 * the chat moves on, and every second while any is active and the page is visible. */
function Subagents({env, chat, chatId, chosen, onChoose}: {env: AppEnv; chat: Chat; chatId: string; chosen: string | undefined; onChoose(id: string | undefined): void}) {
  const [read, setRead] = useState<ChildChat[] | 'failed'>();
  const [asked, setAsked] = useState(0);
  const progress = useChatProgress(chat);
  const children = Array.isArray(read) ? read : undefined;
  const isActive = subagentGroups(children ?? []).some(group => group.title === 'Active');
  useEffect(() => {
    if (progress === undefined) return;
    // A later read that fails keeps the list in hand; only a list never read says it failed.
    const ask = () => void env.daemon.query('sessions.childSessions', {accountId: Number(env.accountId), parentId: chatId, archived: 'exclude'}).then(list => setRead((list ?? []) as ChildChat[]), () => setRead(before => before ?? 'failed'));
    ask();
    if (!isActive) return;
    const timer = setInterval(() => (document.visibilityState === 'visible' ? ask() : undefined), UNDER_WAY_MS);
    return () => clearInterval(timer);
  }, [chatId, asked, progress, isActive]);
  const child = children?.find(each => each.id === chosen);
  if (chosen && child) return <Subagent env={env} child={child} onBack={() => onChoose(undefined)} />;
  if (read === 'failed') return <Failed title={t('Couldn’t load this page')} onRetry={() => (setRead(undefined), setAsked(count => count + 1))} />;
  if (!children) return null;
  const groups = subagentGroups(children);
  if (!groups.length) return <p className="app-panel__empty">{t('No sub-agents yet.')}</p>;
  return (
    <div className="app-subagents">
      {groups.map(group => (
        <section key={group.title} aria-label={GROUP_WORDS[group.title]}>
          <h3 className="app-subagents__heading">{GROUP_WORDS[group.title]}</h3>
          <ul className="app-subagents__list">
            {group.chats.map(each => (
              <li key={each.id}>
                <SubagentRow env={env} child={each} onChoose={() => onChoose(each.id)} />
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

function Subagent({env, child, onBack}: {env: AppEnv; child: ChildChat; onBack(): void}) {
  const chat = useMemo(() => env.openedChat(child.id), [child.id]);
  const mentions = useMemo(() => pageMentions(env.bridge, env.daemon, () => chat.session.get()?.id), [chat]);
  const files = useMemo(() => sideFiles(env, chat), [env, chat]);
  useEffect(() => () => chat.close(), [chat]);
  return (
    <div className="app-subagent">
      <div className="app-subagent__head">
        <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" aria-label={t('Back to sub-agents')} onClick={onBack}>
          <ChevronLeft size={16} strokeWidth={1.75} aria-hidden />
        </button>
        <span className="app-subagent__title">{child.title || t('Untitled')}</span>
      </div>
      <ChatFrame chat={chat} frame="side" mentions={mentions} host={chatHost('side', {newChat() {}, files})} />
    </div>
  );
}

/** The Canvas is its own chunk (its preview engine and diff view): loaded when its tab first opens. */
const CanvasPanel = lazy(() => import('../chat/code/CanvasPanel.tsx'));
const HtmlPreview = lazy(() => import('../chat/visual/VisualBlock.tsx').then(module => ({default: module.VisualCard})));

type Preview = {kind: 'image'; url: string} | {kind: 'text'; text: string; format: 'html' | 'markdown' | undefined} | {kind: 'none'; type: string} | {kind: 'error'; message: string};
const TEXT_TYPES = /^(text\/|application\/(json|xml|javascript|x-sh|yaml|toml))/;

/** A file of the chat: images, sandboxed HTML and Markdown, with source available for all text; over it, Open with its apps. */
function FilePreview({env, chatId, path, files}: {env: AppEnv; chatId: string; path: string; files: FileActions}) {
  const [preview, setPreview] = useState<Preview>();
  const expected = /\.html?$/i.test(path) ? 'html' : /\.(md|markdown)$/i.test(path) ? 'markdown' : undefined;
  const [showSource, setShowSource] = useState(false);
  const wrap = useCodeWrap();
  useEffect(() => {
    let url: string | undefined;
    const reading = new AbortController();
    void (async () => {
      try {
        const response = await env.readFile(chatId, path, reading.signal);
        const type = response.headers.get('content-type') ?? '';
        if (type.startsWith('image/')) {
          const blob = await response.blob();
          if (reading.signal.aborted) return;
          url = URL.createObjectURL(blob);
          const image = new Image();
          image.src = url;
          await image.decode();
          if (!reading.signal.aborted) setPreview({kind: 'image', url});
        } else if (TEXT_TYPES.test(type)) {
          const mime = type.split(';')[0]?.trim().toLowerCase();
          const format = mime === 'text/html' ? 'html' : expected ?? (mime === 'text/markdown' ? 'markdown' : undefined);
          const text = await response.text();
          if (!reading.signal.aborted) setPreview({kind: 'text', text, format});
        } else if (!reading.signal.aborted) setPreview({kind: 'none', type});
      } catch (error) {
        if (!reading.signal.aborted) setPreview({kind: 'error', message: messageOf(error) || t('Could not open the file.')});
      }
    })();
    return () => (reading.abort(), url ? URL.revokeObjectURL(url) : undefined);
  }, [chatId, path]);
  const format = preview?.kind === 'text' ? preview.format : undefined;
  const rendered = format && !showSource;
  const surface = preview ? rendered ? format : undefined : expected;
  return (
    <div className="app-preview" aria-label={path}>
      <div className="app-preview__bar">
        <FileMark path={path} size={20} />
        <span className="app-preview__name" title={path}>{path.split('/').at(-1)}</span>
        {format && (
          <button type="button" className="kit-button kit-button--ghost kit-button--sm" onClick={() => setShowSource(!showSource)}>
            {rendered ? t('View source') : t('Preview')}
          </button>
        )}
        {preview?.kind === 'text' && !rendered && <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" aria-label={t('Wrap lines')} title={t('Wrap lines')} aria-pressed={wrap} onClick={() => setCodeWrap(!wrap)}><WrapText size={16} aria-hidden /></button>}
        <OpenWith actions={files} path={path} />
      </div>
      <div className="app-preview__body" key={surface ?? 'source'} data-rendered={surface}>
        {!preview ? <LoadingRows kind="source" />
          : preview.kind === 'image' ? <img src={preview.url} alt={path.split('/').at(-1)} />
          : preview.kind !== 'text' ? <p className="app-panel__empty">{preview.kind === 'error' ? preview.message : t('No preview for this kind of file.')}</p>
          : !rendered ? <SourcePreview text={preview.text} path={path} wrap={wrap} />
          : <VisualChatContext value={chatId}>
              <Suspense fallback={<LoadingRows kind="source" />}>
                {format === 'html' ? <HtmlPreview html={preview.text} fill /> : <Markdown text={preview.text} isStreaming={false} isDocument />}
              </Suspense>
            </VisualChatContext>}
      </div>
    </div>
  );
}

function SubagentRow({env, child, onChoose}: {env: AppEnv; child: ChildChat; onChoose(): void}) {
  const isRunning = child.status === 'running';
  const calls = useLiveToolCalls(() => env.daemon.query('sessions.liveToolCalls', {accountId: Number(env.accountId), sessionId: child.id}), isRunning);
  const hasFailed = child.status === 'errored' || child.status === 'aborted';
  const line = isRunning || hasFailed ? activityLine({isRunning, calls, hasFailed}) : '';
  return (
    <button type="button" className="app-subagents__row" onClick={onChoose}>
      <span className="app-subagents__title">{child.title || t('Untitled')}</span>
      {line ? <span className="chat-agent-activity" data-running={isRunning || undefined}>{line}</span> : null}
    </button>
  );
}
