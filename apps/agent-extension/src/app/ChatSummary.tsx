import {ChevronDown, ChevronUp, Code2, File, FileDiff, FileText, Folder, GitPullRequest, Globe, Image, List, MessageSquare, Repeat, Smartphone, SquareTerminal, X, Zap} from 'lucide-react';
import {Fragment, lazy, Suspense, useEffect, useId, useMemo, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode} from 'react';
import {cardHost, closeTab, faviconSource, openTab, shownTabs, tabTitle, type ChatTab} from '../chat/agent-tabs/agent-tabs.ts';
import {Favicon} from '../chat/agent-tabs/Favicon.tsx';
import {PR_WORDS, type CodeStatus, type Server} from '../chat/code/code.ts';
import type {Chat} from '../chat/session/store.ts';
import {STATUS_WORDS, statusOf, type AuxCodeAgent} from '../chat/view/aux-code.ts';
import {useSubagents, type SubagentSource} from '../chat/view/SubagentRows.tsx';
import {DeferredFileMark} from '../kit/DeferredFileMark.tsx';
import {ProviderLogo} from '../kit/ProviderLogo.tsx';
import {useMenuBounds} from '../kit/use-menu-bounds.ts';
import {tabIconOf} from '../platform/favicon.ts';
import {messageOf} from '../settings/toasts.ts';
import {t} from '../strings/t.ts';
import {outputFiles, providersOf, SHOWN_ROWS, sourcesOf, subagentsLine, type ChatSource} from './chat-summary.ts';
import type {Outputs} from './chat-aside-shell.tsx';
import type {AppEnv} from './env.ts';
import {auxAddress} from '../platform/pages.ts';
import type {ChatCompilePreview} from '../platform/playbooks.ts';

const RoutineDetails = lazy(() => import('./RoutineDetails.tsx').then(module => ({default: module.RoutineDetails})));

const WIDTH = 300;
const ICON = {size: 16, strokeWidth: 1.75, 'aria-hidden': true} as const;

type SummaryProps = {
  env: AppEnv;
  chat: Chat;
  chatId: string;
  outputs: Outputs;
  servers: readonly Server[];
  auxCode: readonly AuxCodeAgent[];
  subagents: SubagentSource;
  codeStatus?: CodeStatus | undefined;
  onOpenFile(path: string): void;
  onOpenChanges?: (() => void) | undefined;
  onOpenRepoFiles?: (() => void) | undefined;
  onOpenTerminal?: (() => void) | undefined;
  onOpenSimulator?: (() => void) | undefined;
  onOpenSubagents(): void;
  onOpenAuxCode(): void;
  compilePreview?: ChatCompilePreview | undefined;
  onCompilePlaybook?: (() => void) | undefined;
};

export function ChatSummary({env, chat, chatId, outputs, servers, auxCode, subagents: subagentSource, codeStatus, onOpenFile, onOpenChanges, onOpenRepoFiles, onOpenTerminal, onOpenSimulator, onOpenSubagents, onOpenAuxCode, compilePreview, onCompilePlaybook}: SummaryProps) {
  const id = useId();
  const anchor = `--summary-${id.replaceAll(':', '')}`;
  const [isOpen, setOpen] = useState(false);
  const {trigger, popup} = useMenuBounds(isOpen, WIDTH, 560, 'below-end');
  const sourceRows = useSyncExternalStore(chat.transcript.subscribe, () => chat.transcript.get().sourceRows);
  const sources = useMemo(() => sourcesOf(sourceRows), [sourceRows]);
  const files = useMemo(() => outputFiles(outputs.files), [outputs.files]);
  const subagents = useSubagents(chat, subagentSource);
  const spawned = [...(subagents?.items.values() ?? [])];
  const close = () => popup.current?.matches(':popover-open') && popup.current.hidePopover();
  const acting = (action: () => void) => () => (close(), action());
  const settingsOf = (routineId: string) => auxAddress(`/u/${env.accountId}/settings/routines?${new URLSearchParams({mode: 'edit', id: routineId})}`);

  const tabActions = {...(env.browserTabs ? {tabs: env.browserTabs} : {}), ...(env.bridge ? {bridge: env.bridge} : {}), open: env.open};
  const showTab = (tab: ChatTab) => void openTab(tabActions, tab, chat.session.get()?.browserBinding?.windowId).finally(outputs.rereadTabs);
  const closeAgentTab = (tab: ChatTab) =>
    void closeTab({...tabActions, removeFromList: each => env.daemon.mutate('sessions.tabs.remove', {sessionId: chatId, sessionTabId: each.id, accountId: Number(env.accountId)})}, tab)
      .catch(error => env.toaster.show({kind: 'error', title: messageOf(error) || t('Could not close the tab.')}))
      .finally(outputs.rereadTabs);
  const openSource = (source: ChatSource) => (source.kind === 'tab' ? env.open(source.url) : source.kind === 'chat' ? env.openChat(source.chatId) : onOpenFile(source.path));

  const sections: {key: string; node: ReactNode}[] = [];
  if (codeStatus?.repo) {
    const workspaceRows: ReactNode[] = [];
    if (onOpenChanges) {
      const dirty = codeStatus.dirty ?? 0;
      workspaceRows.push(
        <Row
          key="changes"
          icon={<FileDiff {...ICON} />}
          name={t('Changes')}
          detail={dirty > 0 ? (dirty === 1 ? t('1 file') : t('{1} files', dirty)) : t('Clean')}
          onClick={acting(onOpenChanges)}
        />,
      );
    }
    if (onOpenRepoFiles) {
      workspaceRows.push(
        <Row
          key="repo-files"
          icon={<Folder {...ICON} />}
          name={t('Files')}
          detail={codeStatus.branch || undefined}
          onClick={acting(onOpenRepoFiles)}
        />,
      );
    }
    if (onOpenTerminal) {
      workspaceRows.push(
        <Row
          key="terminal"
          icon={<SquareTerminal {...ICON} />}
          name={t('Terminal')}
          detail={codeStatus.terminal ? t('Running') : undefined}
          onClick={acting(onOpenTerminal)}
        />,
      );
    }
    if (codeStatus.pr) {
      const pr = codeStatus.pr;
      workspaceRows.push(
        <Row
          key={`pr-${pr.number}`}
          icon={<GitPullRequest {...ICON} />}
          name={t('PR #{1}', pr.number)}
          detail={PR_WORDS[pr.state]}
          title={pr.title || pr.url}
          onClick={acting(() => env.open(pr.url))}
        />,
      );
    }
    if (onOpenSimulator) {
      workspaceRows.push(
        <Row
          key="simulator"
          icon={<Smartphone {...ICON} />}
          name={t('iOS Simulator')}
          onClick={acting(onOpenSimulator)}
        />,
      );
    }
    if (workspaceRows.length) {
      sections.push({key: 'workspace', node: <Section title={t('Workspace')} rows={workspaceRows} />});
    }
  }
  if (outputs.routine) sections.push({key: 'routine', node: <Suspense fallback={null}><RoutineDetails env={env} routine={outputs.routine} onChanged={outputs.reread} /></Suspense>});
  else if (outputs.routines.length)
    sections.push({key: 'routines', node: (
      <Section title={t('Routines')} rows={outputs.routines.map(routine => <Row key={routine.id} icon={<Repeat {...ICON} />} name={routine.name} detail={routine.status === 'paused' ? t('Paused') : t('Active')} onClick={acting(() => env.open(settingsOf(routine.id)))} />)} />
    )});
  if (servers.length || files.length)
    sections.push({key: 'outputs', node: (
      <Section title={t('Outputs')} rows={[
        ...servers.map(server => <Row key={server.url} icon={<Globe {...ICON} />} name={`localhost:${server.port}`} detail={server.command} title={t('Open {1} beside the chat', server.url)} onClick={acting(() => (env.openBeside ?? env.open)(server.url))} />),
        ...files.map(file => <Row key={file.path} icon={<DeferredFileMark path={file.path} size={16} />} name={file.name} detail={file.folder.replace(/^artifacts(?:\/|$)/, '')} title={file.path} onClick={acting(() => onOpenFile(file.path))} />),
      ]} />
    )});
  const agentTabs = shownTabs(outputs.tabs);
  if (agentTabs.length)
    sections.push({key: 'tabs', node: (
      <Section title={t('Agent tabs')} rows={agentTabs.map(tab => (
        <div key={tab.id} className="kit-menu__row">
          <Row icon={<Favicon source={faviconSource(tab)} size={16} />} name={tabTitle(tab)} detail={cardHost(tab)} title={t('Switch to tab')} isDisabled={!tab.targetId} onClick={acting(() => showTab(tab))} />
          <button type="button" className="kit-menu__action" aria-label={t('Close tab')} title={t('Close tab')} onClick={() => closeAgentTab(tab)}>
            <X size={14} strokeWidth={1.75} aria-hidden />
          </button>
        </div>
      ))} />
    )});
  if (spawned.length)
    sections.push({key: 'subagents', node: (
      <Section title={t('Sub-agents')} rows={[
        <Row
          key="all"
          icon={<span className="app-chat-summary__marks" aria-hidden>{providersOf(spawned).map(provider => <ProviderLogo key={provider} provider={provider} size={14} />)}</span>}
          name={subagentsLine(spawned)}
          onClick={acting(onOpenSubagents)}
        />,
      ]} />
    )});
  if (auxCode.length)
    sections.push({key: 'aux-code', node: (
      <Section title={t('Aux Code')} rows={auxCode.map(agent => <Row key={agent.id} icon={<Code2 {...ICON} />} name={agent.title || t('Untitled')} detail={STATUS_WORDS[statusOf(agent)]} onClick={acting(onOpenAuxCode)} />)} />
    )});
  if (sources.length)
    sections.push({key: 'sources', node: (
      <Section title={t('Sources')} rows={sources.map(source => <Row key={source.key} icon={<SourceIcon env={env} chatId={chatId} source={source} />} name={source.kind === 'tab' ? source.title : source.name} detail={source.kind === 'tab' ? URL.parse(source.url)?.hostname : undefined} title={source.kind === 'tab' ? source.url : source.kind === 'file' ? source.path : undefined} onClick={acting(() => openSource(source))} />)} />
    )});
  if (compilePreview?.eligible && compilePreview.draft && onCompilePlaybook)
    sections.push({key: 'fast-action', node: (
      <Section title={t('Fast action')} rows={[
        <Row
          key="compile"
          icon={<Zap {...ICON} />}
          name={t('Compile to Fast Action')}
          detail={compilePreview.stepCount === 1 ? t('1 step · $0') : t('{1} steps · $0', compilePreview.stepCount)}
          onClick={acting(onCompilePlaybook)}
        />,
      ]} />
    )});

  const isEmpty = sections.length === 0;
  // The last thing in it gone (a tab closed from it), the pane closes with it.
  useEffect(() => void (isEmpty && close()), [isEmpty]);
  // The arrows move between the pane's rows; a row's own menu (Routine details') keeps its keys.
  const moveFocus = (event: KeyboardEvent<HTMLDivElement>) => {
    if ((event.target as Element).closest('[popover]') !== event.currentTarget) return;
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const rows = [...event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled):not(.kit-menu__action)')].filter(row => row.closest('[popover]') === event.currentTarget);
    if (!rows.length) return;
    event.preventDefault();
    const index = rows.indexOf(event.target as HTMLElement);
    const next = event.key === 'Home' ? rows[0] : event.key === 'End' ? rows.at(-1) : rows[(index + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length];
    next?.focus();
    next?.scrollIntoView({block: 'nearest'});
  };
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="kit-button kit-button--ghost kit-button--icon kit-button--pill app-aside-controls__summary"
        aria-label={t('Summary')}
        title={isOpen ? undefined : t('Summary')}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        disabled={isEmpty}
        popoverTarget={id}
        style={{anchorName: anchor}}
      >
        <List size={16} strokeWidth={1.75} aria-hidden />
      </button>
      {/* Its rows stay mounted while it is closed: a dialog Routine details opens outlives the pane, which it closes. */}
      <div
        ref={popup}
        id={id}
        popover="auto"
        role="dialog"
        aria-label={t('Summary')}
        className="kit-menu kit-menu--end app-chat-summary"
        style={{positionAnchor: anchor}}
        onBeforeToggle={event => event.target === event.currentTarget && setOpen(event.newState === 'open')}
        onToggle={event => event.target === event.currentTarget && event.newState === 'open' && event.currentTarget.querySelector<HTMLElement>('button:not(:disabled)')?.focus()}
        onKeyDown={moveFocus}
      >
        {sections.map((section, index) => (
          <Fragment key={section.key}>
            {index ? <hr className="kit-menu__separator" /> : null}
            {section.node}
          </Fragment>
        ))}
      </div>
    </>
  );
}

/** A section's heading and its rows: the first few, and "View all" for the rest. */
function Section({title, rows}: {title: string; rows: ReactNode[]}) {
  const [isAll, setAll] = useState(false);
  return (
    <section className="app-chat-summary__section" aria-label={title}>
      <h2 className="kit-menu__label">{title}</h2>
      {isAll ? rows : rows.slice(0, SHOWN_ROWS)}
      {rows.length > SHOWN_ROWS ? (
        <button type="button" className="kit-menu__item app-chat-summary__more" aria-expanded={isAll} onClick={() => setAll(!isAll)}>
          {isAll ? <ChevronUp {...ICON} /> : <ChevronDown {...ICON} />}
          <span className="kit-menu__name">{isAll ? t('Show less') : t('View all ({1})', rows.length)}</span>
        </button>
      ) : null}
    </section>
  );
}

function Row({icon, name, detail, title, isDisabled, onClick}: {icon: ReactNode; name: string; detail?: string | undefined; title?: string | undefined; isDisabled?: boolean; onClick(): void}) {
  return (
    <button type="button" className="kit-menu__item" title={title} disabled={isDisabled} onClick={onClick}>
      {icon}
      <span className="kit-menu__name">{name}</span>
      {detail ? <span className="app-chat-summary__detail">{detail}</span> : null}
    </button>
  );
}

/** A source's mark: a tab's favicon, a picture's own thumbnail, else its kind's icon. */
function SourceIcon({env, chatId, source}: {env: AppEnv; chatId: string; source: ChatSource}) {
  if (source.kind === 'tab') return <Favicon source={tabIconOf(source)} size={16} />;
  if (source.kind === 'chat') return <MessageSquare {...ICON} />;
  if (source.mimeType.startsWith('image/')) return <Thumbnail env={env} chatId={chatId} path={source.path} />;
  return source.mimeType.startsWith('text/') ? <FileText {...ICON} /> : <File {...ICON} />;
}

function Thumbnail({env, chatId, path}: {env: AppEnv; chatId: string; path: string}) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    const reading = new AbortController();
    let made: string | undefined;
    void env.readFile(chatId, path, reading.signal).then(async response => {
      const blob = response.ok ? await response.blob() : undefined;
      if (blob?.type.startsWith('image/') && !reading.signal.aborted) setUrl((made = URL.createObjectURL(blob)));
    }).catch(() => {});
    return () => (reading.abort(), made ? URL.revokeObjectURL(made) : undefined);
  }, [chatId, path]);
  return url ? <img className="app-chat-summary__picture" src={url} alt="" /> : <Image {...ICON} />;
}
