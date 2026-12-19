import './swarm.css';
import {Archive, ArchiveRestore, ChevronRight, MessageSquare, Network, Plus, Square, UserPlus} from 'lucide-react';
import {useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore} from 'react';
import {ago} from '../app/chat-row.ts';
import type {AppEnv} from '../app/env.ts';
import type {AvailableModel} from '../chat/composer/models.ts';
import type {Chat} from '../chat/session/store.ts';
import {moveBetweenTabs} from '../kit/tabs.ts';
import {Confirm, EmptyState, Failed, Skeleton} from '../settings/kit/Kit.tsx';
import {joinTitle} from '../settings/tab-title.ts';
import {messageOf} from '../settings/toasts.ts';
import {t} from '../strings/t.ts';
import {AddWorkerDialog} from './AddWorkerDialog.tsx';
import {StorageWarning} from './StorageWarning.tsx';
import {createSwarmClient, type SwarmClient} from './api.ts';
import {Feed} from './Feed.tsx';
import {Graph} from './Graph.tsx';
import {Members, type MemberActions} from './Members.tsx';
import {countsOf, liveStep, memberMatcher, merged, previewOf, seenKey, stateSummary, unreadCount} from './model.ts';
import {Overview} from './Overview.tsx';
import {authorOf, Avatar, AvatarStack, StatusPill, type TextActions} from './parts.tsx';
import type {SwarmDetail, SwarmMessage, SwarmSummary} from './types.ts';
import {useChatSwarm, useChatSwarmKnown} from './use-swarm.ts';

const TABS = ['Overview', 'Feed', 'Members', 'Graph'] as const;
type Tab = (typeof TABS)[number];
const TAB_WORDS: Readonly<Record<Tab, string>> = {Feed: t('Feed'), Members: t('Members'), Graph: t('Mentions'), Overview: t('Overview')};
/** Posts read when the board opens, and per Load earlier. */
const PAGE = 200;
/** Posts read per page when catching up after time away. */
const CATCH_UP = 500;
const SKELETON_RADIUS = 'calc(var(--aux-radius-xl) * var(--aux-corner-extent))';

const readSeen = (swarmId: string): number | undefined => {
  const value = Number(localStorage.getItem(seenKey(swarmId)));
  return Number.isFinite(value) && value > 0 ? value : undefined;
};

/** The minute's time, so "2 minutes ago" moves on its own. */
function useNow(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

export function SwarmPage({env, swarmId}: {env: AppEnv; swarmId?: string}) {
  const client = useMemo(() => createSwarmClient(env.daemon, env.subscribe), [env.daemon, env.subscribe]);
  return swarmId ? <SwarmBoard env={env} client={client} swarmId={swarmId} place="page" /> : <SwarmList env={env} client={client} />;
}

export function SwarmPanel({env, chat, chatId}: {env: AppEnv; chat: Chat; chatId: string}) {
  const client = chat.swarm();
  const started = useSyncExternalStore(chat.swarmStarted.subscribe, chat.swarmStarted.get);
  const swarm = useChatSwarm(client, chatId, started);
  const isKnown = useChatSwarmKnown(client, chatId);
  if (swarm) return <SwarmBoard key={swarm.detail.swarm.swarmId} env={env} client={client} swarmId={swarm.detail.swarm.swarmId} place="panel" chatId={chatId} />;
  if (!isKnown) return <div className="swarm-board swarm-board--panel" aria-busy><BoardSkeleton /></div>;
  return (
    <div className="swarm-board swarm-board--panel swarm-board--none">
      <EmptyState icon={<Network size={20} strokeWidth={1.75} aria-hidden />} title={t('Not in a swarm')} description={t('Type /swarm and a task in any chat to have a team of agents work on it.')} />
    </div>
  );
}

function BoardSkeleton() {
  return (
    <>
      <Skeleton width="60%" height={28} radius={SKELETON_RADIUS} />
      <Skeleton width="100%" height={24} radius={SKELETON_RADIUS} />
      {[0, 1, 2, 3].map(index => <Skeleton key={index} width="100%" height={72} radius={SKELETON_RADIUS} />)}
    </>
  );
}

// ---- The list

/** A swarm with members at work or parked for a wake: archiving it stops them, so the person is asked first. */
const isLive = (swarm: SwarmSummary) => swarm.status === 'working' || swarm.status === 'waiting';

/** Archive and its way back, as a toast's Undo: shared by the list and the board. */
function useArchive(env: AppEnv, client: SwarmClient, after: () => void) {
  const failed = (failure: unknown) => env.toaster.show({kind: 'error', title: messageOf(failure) || t('Something went wrong')});
  const unarchive = (swarmId: string) => client.unarchive(swarmId).then(after, failed);
  const archive = (swarmId: string) => client.archive(swarmId).then(() => {
    after();
    env.toaster.show({kind: 'success', title: t('Swarm archived'), action: {label: t('Undo'), run: () => void unarchive(swarmId)}});
  }, failed);
  return {archive, unarchive};
}

const ARCHIVE_QUESTION = () => ({title: t('Archive this swarm?'), description: t('Every member stops and the swarm leaves the list. Its chats, branches and board stay, and you can unarchive it.'), action: t('Archive')});

function SwarmList({env, client}: {env: AppEnv; client: SwarmClient}) {
  const [lists, setLists] = useState<{active: SwarmSummary[]; archived: SwarmSummary[]} | 'failed'>();
  const [isShowingArchived, setShowingArchived] = useState(false);
  const [asking, setAsking] = useState<string>();
  const now = useNow();
  const read = useCallback(() => Promise.all([client.list(), client.list(true)]).then(
    ([active, archived]) => setLists({active, archived}),
    () => setLists(current => (current && current !== 'failed' ? current : 'failed')),
  ), [client]);
  const {archive, unarchive} = useArchive(env, client, () => void read());
  useEffect(() => void (document.title = t('Swarms')), []);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const soon = () => (clearTimeout(timer), (timer = setTimeout(() => void read(), 400)));
    const stop = client.watch(soon, soon);
    void read();
    return () => (clearTimeout(timer), stop());
  }, [client, read]);
  const hasArchived = lists !== undefined && lists !== 'failed' && lists.archived.length > 0;
  // Unarchiving the last archived swarm leaves nothing to show there.
  useEffect(() => {
    if (!hasArchived) setShowingArchived(false);
  }, [hasArchived]);
  const shown = lists && lists !== 'failed' ? (isShowingArchived ? lists.archived : lists.active) : [];
  const onArchive = (swarm: SwarmSummary) => (isLive(swarm) ? setAsking(swarm.swarmId) : void archive(swarm.swarmId));
  return (
    <>
      <header className="app-bar">
        <nav aria-label={t('Breadcrumb')} className="app-crumbs">
          <a href={`#/u/${env.accountId}/tasks`}>{t('Chats')}</a>
          <ChevronRight size={14} strokeWidth={1.75} aria-hidden />
          <strong>{t('Swarms')}</strong>
        </nav>
      </header>
      <div className="app-column swarm-page">
        <div className="swarm-list__heading">
          <h1 className="app-title">{t('Swarms')}</h1>
          <p>{t('Type /swarm and a task in any chat to have a team of agents work on it.')}</p>
        </div>
        {hasArchived ? (
          <div className="app-chips swarm-list__views" role="radiogroup" aria-label={t('Show')}>
            <button type="button" role="radio" aria-checked={!isShowingArchived} onClick={() => setShowingArchived(false)}>{t('Active')}</button>
            <button type="button" role="radio" aria-checked={isShowingArchived} onClick={() => setShowingArchived(true)}>
              {t('Archived')}<span className="swarm-list__count">{lists.archived.length}</span>
            </button>
          </div>
        ) : null}
        {lists === undefined ? (
          <div className="swarm-list" aria-busy>{[0, 1, 2].map(index => <Skeleton key={index} width="100%" height={112} radius={SKELETON_RADIUS} />)}</div>
        ) : lists === 'failed' ? (
          <Failed title={t('Couldn’t load this page')} onRetry={() => (setLists(undefined), void read())} />
        ) : shown.length === 0 ? (
          <EmptyState icon={<Network size={20} strokeWidth={1.75} aria-hidden />} title={hasArchived ? t('No active swarms') : t('No swarms yet')} description={t('A swarm is a coordinator and the agents it brings in, working together on one board.')}>
            <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => env.navigate(`/u/${env.accountId}/tasks/new`)}>
              <Plus size={14} strokeWidth={1.75} aria-hidden />
              {t('New chat')}
            </button>
          </EmptyState>
        ) : (
          <ul className="swarm-list">
            {shown.map(swarm => <SwarmCard key={swarm.swarmId} env={env} swarm={swarm} now={now} onArchive={() => onArchive(swarm)} onUnarchive={() => void unarchive(swarm.swarmId)} />)}
          </ul>
        )}
      </div>
      <Confirm question={asking ? ARCHIVE_QUESTION() : undefined} onAnswer={isConfirmed => (setAsking(undefined), isConfirmed && asking ? void archive(asking) : undefined)} />
    </>
  );
}

function SwarmCard({env, swarm, now, onArchive, onUnarchive}: {env: AppEnv; swarm: SwarmSummary; now: number; onArchive(): void; onUnarchive(): void}) {
  const last = swarm.lastMessage;
  const folder = swarm.cwd.split('/').filter(Boolean).at(-1);
  const isArchived = swarm.archivedAt !== null;
  return (
    <li className="swarm-card__item">
      <a className="swarm-card" href={`#/u/${env.accountId}/swarm/${encodeURIComponent(swarm.swarmId)}`} data-status={swarm.status}>
        <span className="swarm-card__head">
          <span className="swarm-card__title">{swarm.title || t('Swarm')}</span>
          <StatusPill status={swarm.status} />
        </span>
        <span className="swarm-card__meta">
          {swarm.status === 'done' ? null : <span>{stateSummary(swarm.counts)}</span>}
          {folder ? <span className="swarm-board__folder" dir="ltr" title={swarm.cwd}>{folder}</span> : null}
          <time dateTime={swarm.updatedAt} title={new Date(swarm.updatedAt).toLocaleString()}>{ago(swarm.updatedAt, now)}</time>
        </span>
        {last ? (
          <span className="swarm-card__last">
            {last.kind === 'system' ? null : <Avatar name={last.agent} size="sm" />}
            <span className="swarm-card__who" dir="ltr">{authorOf(last)}</span>
            <span className="swarm-card__preview">{previewOf(last.text, 200)}</span>
          </span>
        ) : null}
      </a>
      <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm kit-button--pill swarm-card__archive"
        aria-label={isArchived ? t('Unarchive') : t('Archive')} title={isArchived ? t('Unarchive') : t('Archive')} onClick={isArchived ? onUnarchive : onArchive}>
        {isArchived ? <ArchiveRestore size={14} strokeWidth={1.75} aria-hidden /> : <Archive size={14} strokeWidth={1.75} aria-hidden />}
      </button>
    </li>
  );
}

// ---- The board

type Board = {messages: SwarmMessage[]; head: number; hasEarlier: boolean};
type Question = {kind: 'stop'} | {kind: 'kill'; name: string} | {kind: 'archive'};

/** `page`: the board's own page, with its crumbs. `panel`: in the side panel of chat `chatId`, its head compact and its own
 * box scrolling, so the chat beside it keeps its place. */
function SwarmBoard({env, client, swarmId, place, chatId}: {env: AppEnv; client: SwarmClient; swarmId: string; place: 'page' | 'panel'; chatId?: string}) {
  const isPanel = place === 'panel';
  const [detail, setDetail] = useState<SwarmDetail | 'failed'>();
  const [board, setBoard] = useState<Board>();
  const [tab, setTab] = useState<Tab>('Overview');
  const tabPanel = useRef<HTMLDivElement>(null);
  // A tab chosen opens at its start (the Feed then goes to its newest post itself): in the panel the tabs share one box, and
  // on the page the tabs stay stuck over a long Feed, so either would keep the last tab's scroll. Done before it renders,
  // since the Feed's own opening runs before any effect here.
  const chooseTab = (next: Tab) => {
    const panel = tabPanel.current, tabs = panel?.previousElementSibling;
    if (next !== tab && panel && tabs instanceof HTMLElement) {
      if (isPanel) panel.scrollTop = 0;
      else if (panel.getBoundingClientRect().top < tabs.getBoundingClientRect().bottom) {
        panel.style.scrollMarginTop = `${tabs.offsetHeight}px`;
        panel.scrollIntoView({block: 'start'});
      }
    }
    setTab(next);
  };
  const [focus, setFocus] = useState<{seq: number; nonce: number}>();
  const [member, setMember] = useState('');
  const [models, setModels] = useState<AvailableModel[]>();
  const [question, setQuestion] = useState<Question>();
  const [isAdding, setAdding] = useState(false);
  const [title, setTitle] = useState('');
  const seenAtOpen = useMemo(() => readSeen(swarmId), [swarmId]);
  const [seen, setSeen] = useState(seenAtOpen ?? 0);
  const now = useNow();
  const boardRef = useRef(board);
  boardRef.current = board;
  const swarm = detail && detail !== 'failed' ? detail : undefined;
  const failed = (failure: unknown) => env.toaster.show({kind: 'error', title: messageOf(failure) || t('Something went wrong')});

  const takePage = (page: {head: number; messages: SwarmMessage[]; hasEarlier: boolean}, isNewer: boolean) => setBoard(current => {
    if (!current) return {messages: page.messages, head: page.head, hasEarlier: page.hasEarlier};
    // A page that does not meet what is held (more missed than a page holds) starts the board again from it.
    if (isNewer && page.messages.length && page.messages[0]!.seq > (current.messages.at(-1)?.seq ?? 0) + 1) return {messages: page.messages, head: page.head, hasEarlier: true};
    return {messages: merged(current.messages, page.messages), head: Math.max(current.head, page.head), hasEarlier: isNewer ? current.hasEarlier : page.hasEarlier};
  });
  const load = useCallback(async () => {
    try {
      const [got, page] = await Promise.all([client.get(swarmId), client.board(swarmId, {limit: PAGE})]);
      setDetail(got);
      takePage(page, true);
    } catch {
      setDetail(current => current && current !== 'failed' ? current : 'failed');
    }
  }, [client, swarmId]);
  const readDetail = useCallback(() => client.get(swarmId).then(setDetail, () => {}), [client, swarmId]);
  const {archive, unarchive} = useArchive(env, client, () => void readDetail());
  // Everything since the last post held, page by page, so a long time away leaves no hole.
  const catchUp = useCallback(async () => {
    const held = boardRef.current;
    if (!held) return load();
    void readDetail();
    let since = held.messages.at(-1)?.seq ?? held.head;
    for (;;) {
      const page = await client.board(swarmId, {since, limit: CATCH_UP}).catch(() => undefined);
      if (!page) return;
      takePage(page, true);
      const last = page.messages.at(-1)?.seq;
      if (last === undefined || page.messages.length < CATCH_UP || last >= page.head) return;
      since = last;
    }
  }, [client, swarmId, load, readDetail]);

  useEffect(() => {
    void load();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const soon = (wait: number) => (clearTimeout(timer), (timer = setTimeout(() => void readDetail(), wait)));
    const stop = client.watch(event => {
      if (event.swarmId !== swarmId) return;
      // A post, or a channel made or archived (its line rides on the event), joins the feed at once.
      if (!event.message) return soon(250);
      const step = liveStep(boardRef.current?.head ?? 0, event.message);
      if (step === 'append' && event.message) {
        const message = event.message;
        setBoard(current => current && {...current, messages: merged(current.messages, [message]), head: Math.max(current.head, message.seq)});
      } else if (step === 'refetch' && boardRef.current) void catchUp();
      // Who posted, and the arrows between members, follow the post a moment later.
      soon(1200);
    // Each confirmation (the first included) reads again what may have changed while the subscription was being made.
    }, () => void (boardRef.current ? catchUp() : undefined));
    return () => (clearTimeout(timer), stop());
  }, [client, swarmId]);

  useEffect(() => void (swarm ? setTitle(swarm.swarm.title) : undefined), [swarm?.swarm.title]);
  useEffect(() => void (isPanel ? undefined : (document.title = swarm ? joinTitle(t('Swarms'), swarm.swarm.title || t('Swarm')) : t('Swarms'))), [swarm?.swarm.title]);
  useEffect(() => {
    if ((tab !== 'Members' && !isAdding) || models) return;
    void env.daemon.query('models.listAvailable', {accountId: Number(env.accountId)}).then(list => setModels(Array.isArray(list) ? list as AvailableModel[] : []), () => setModels([]));
  }, [tab, isAdding]);

  const earlier = async () => {
    const first = boardRef.current?.messages[0]?.seq;
    if (first === undefined) return;
    await client.board(swarmId, {before: first, limit: PAGE}).then(page => takePage(page, false), failed);
  };
  // A `#12` pressed anywhere: the Feed, with earlier posts read until it is there.
  const goTo = async (seq: number) => {
    setTab('Feed');
    for (let tries = 0; tries < 20; tries += 1) {
      const held = boardRef.current;
      if (!held || held.messages.some(message => message.seq === seq) || !held.hasEarlier || (held.messages[0]?.seq ?? 0) <= seq) break;
      const page = await client.board(swarmId, {before: held.messages[0]!.seq, limit: 500}).catch(() => undefined);
      if (!page) break;
      takePage(page, false);
      boardRef.current = {messages: merged(page.messages, held.messages), head: held.head, hasEarlier: page.hasEarlier};
    }
    setFocus(current => ({seq, nonce: (current?.nonce ?? 0) + 1}));
  };
  const showMember = (name: string) => (setMember(name), setTab('Feed'));
  const textActions: TextActions = {isMember: memberMatcher(swarm?.members ?? []), onRef: seq => void goTo(seq), onMember: showMember};
  const markSeen = (seq: number) => {
    if (seq <= seen) return;
    setSeen(seq);
    try {
      localStorage.setItem(seenKey(swarmId), String(seq));
    } catch {
      // Storage full or refused: the line moves only for this page.
    }
  };

  const memberActions: MemberActions = {
    onOpenChat: env.openChat,
    onRef: seq => void goTo(seq),
    onWake: name => void client.wake(swarmId, name).then(woke => (woke ? readDetail() : env.toaster.show({kind: 'success', title: t('{1} is already awake.', name)})), failed),
    onSetModel: (name, provider, modelId) => client.setModel(swarmId, name, provider, modelId).then(() => readDetail(), failed),
    onKill: name => setQuestion({kind: 'kill', name}),
  };
  const answer = (isConfirmed: boolean) => {
    const asked = question;
    setQuestion(undefined);
    if (!isConfirmed || !asked) return;
    if (asked.kind === 'stop') void client.stop(swarmId).then(() => readDetail(), failed);
    else if (asked.kind === 'archive') void archive(swarmId);
    else void client.kill(swarmId, asked.name).then(() => readDetail(), failed);
  };
  const rename = async () => {
    if (!swarm) return;
    const next = title.trim();
    if (next === swarm.swarm.title) return;
    if (!next) return setTitle(swarm.swarm.title);
    await client.rename(swarmId, next).then(saved => (setTitle(saved), readDetail()), failure => (failed(failure), setTitle(swarm.swarm.title)));
  };

  const crumbs = (
    <nav aria-label={t('Breadcrumb')} className="app-crumbs">
      <a href={`#/u/${env.accountId}/swarm`}>{t('Swarms')}</a>
      <ChevronRight size={14} strokeWidth={1.75} aria-hidden />
      <strong>{swarm ? swarm.swarm.title || t('Swarm') : ''}</strong>
    </nav>
  );
  const retry = <Failed title={t('Couldn’t load this page')} onRetry={() => (setDetail(undefined), void load())} />;
  if (detail === 'failed') return isPanel ? <div className="swarm-board swarm-board--panel">{retry}</div> : <><header className="app-bar">{crumbs}</header><div className="app-column swarm-page">{retry}</div></>;
  if (!swarm || !board) {
    return isPanel ? <div className="swarm-board swarm-board--panel" aria-busy><BoardSkeleton /></div> : (
      <>
        <header className="app-bar">{crumbs}</header>
        <div className="app-column swarm-page" aria-busy><BoardSkeleton /></div>
      </>
    );
  }
  const counts = countsOf(swarm.members);
  const unread = tab === 'Feed' ? 0 : unreadCount(board.messages, seen);
  // Something for Stop all to stop: a member mid-turn, or a team member parked for a wake. The coordinator waiting on its
  // own is a finished or stopped swarm, which a post wakes.
  const isRunning = swarm.members.some(each => each.state === 'working' || (each.state === 'waiting' && each.role !== 'coordinator'));
  const folder = swarm.swarm.cwd.split('/').filter(Boolean).at(-1);
  const isArchived = swarm.swarm.archivedAt !== null;
  // The coordinator's chat is where the person steers: offered on the page, and in the panel of any chat but the coordinator's.
  const coordinatorChat = chatId === swarm.swarm.coordinatorId ? null : (
    <button type="button" className={isPanel ? 'kit-button kit-button--ghost kit-button--icon-sm' : 'kit-button kit-button--secondary kit-button--sm'}
      aria-label={t('Open coordinator chat')} title={t('Open coordinator chat')} onClick={() => env.openChat(swarm.swarm.coordinatorId)}>
      <MessageSquare size={14} strokeWidth={1.75} aria-hidden />
      {isPanel ? null : <span className="swarm-bar__chat-label">{t('Open coordinator chat')}</span>}
    </button>
  );
  const actions = (
    <div className="swarm-bar__actions">
      {coordinatorChat}
      {isArchived ? (
        <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => void unarchive(swarmId)}>
          <ArchiveRestore size={14} strokeWidth={1.75} aria-hidden />
          {t('Unarchive')}
        </button>
      ) : (
        <>
          <button type="button" className={isPanel ? 'kit-button kit-button--ghost kit-button--icon-sm' : 'kit-button kit-button--outline kit-button--sm'}
            aria-label={t('Add worker')} title={t('Add worker')} onClick={() => setAdding(true)}>
            <UserPlus size={14} strokeWidth={1.75} aria-hidden />
            {isPanel ? null : <span className="swarm-bar__chat-label">{t('Add worker')}</span>}
          </button>
          <button type="button" className="kit-button kit-button--outline kit-button--sm swarm-bar__stop" disabled={!isRunning} onClick={() => setQuestion({kind: 'stop'})}>
            <Square size={12} strokeWidth={1.75} aria-hidden />
            {t('Stop all')}
          </button>
          <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" aria-label={t('Archive')} title={t('Archive')}
            onClick={() => (isLive(swarm.swarm) ? setQuestion({kind: 'archive'}) : void archive(swarmId))}>
            <Archive size={14} strokeWidth={1.75} aria-hidden />
          </button>
        </>
      )}
    </div>
  );
  const name = (
    <input aria-label={t('Swarm name')} maxLength={80} value={title} onChange={event => setTitle(event.target.value)} onBlur={() => void rename()}
      onKeyDown={event => (event.key === 'Enter' && !event.nativeEvent.isComposing ? event.currentTarget.blur() : event.key === 'Escape' ? (setTitle(swarm.swarm.title), event.currentTarget.blur()) : undefined)} />
  );
  const meta = (
    <div className="swarm-board__meta">
      <StatusPill status={swarm.swarm.status} />
      {isArchived ? <span className="swarm-chip">{t('Archived')}</span> : null}
      {swarm.swarm.status === 'done' ? null : <span>{stateSummary(counts)}</span>}
      <AvatarStack members={swarm.members.filter(each => each.state !== 'killed')} most={isPanel ? 6 : 8} />
      {folder ? <span className="swarm-board__folder" dir="ltr" title={swarm.swarm.cwd}>{folder}</span> : null}
      <time dateTime={swarm.swarm.createdAt} title={new Date(swarm.swarm.createdAt).toLocaleString()}>{t('Started {1}', ago(swarm.swarm.createdAt, now))}</time>
    </div>
  );
  const body = (
    <>
      <StorageWarning pressure={swarm.storagePressure} />
      <div className="app-tabs swarm-board__tabs" role="tablist" aria-label={t('Swarm')} onKeyDown={event => moveBetweenTabs(event, TABS, tab, chooseTab)}>
        {TABS.map(each => (
          <button key={each} type="button" role="tab" id={`swarm-tab-${each}`} aria-controls="swarm-tabpanel" aria-selected={tab === each} tabIndex={tab === each ? 0 : -1} onClick={() => chooseTab(each)}>
            {TAB_WORDS[each]}
            {each === 'Feed' && unread ? <span className="swarm-board__unread" aria-label={t('{1} new', unread)}>{unread > 99 ? '99+' : unread}</span> : null}
            {each === 'Members' ? <span className="swarm-board__count">{swarm.members.filter(one => one.state !== 'killed').length}</span> : null}
          </button>
        ))}
      </div>
      <div ref={tabPanel} id="swarm-tabpanel" role="tabpanel" aria-labelledby={`swarm-tab-${tab}`} className="swarm-board__panel" data-swarm-scroller={isPanel || undefined}>
        {tab === 'Feed' ? (
          <Feed detail={swarm} messages={board.messages} hasEarlier={board.hasEarlier} seenAtOpen={seenAtOpen} focus={focus} onFocused={() => setFocus(undefined)} now={now}
            onEarlier={earlier} onSeen={markSeen} onRef={seq => void goTo(seq)} onMember={showMember} onOpenChat={env.openChat} member={member} onMemberFilter={setMember}
            {...(isArchived ? {} : {onPost: (text: string, channel: string | undefined) => client.post(swarmId, text, channel).then(() => catchUp())})} />
        ) : tab === 'Members' ? (
          <Members detail={swarm} messages={board.messages} models={models} now={now} actions={memberActions} />
        ) : tab === 'Graph' ? (
          <Graph detail={swarm} onMember={showMember} />
        ) : (
          <Overview detail={swarm} messages={board.messages} now={now} actions={textActions} />
        )}
      </div>
    </>
  );
  const confirm = (
    <Confirm
      question={question?.kind === 'stop' ? {title: t('Stop every member?'), description: t('Each member’s current turn ends. A post that names one wakes it again.'), action: t('Stop all')}
        : question?.kind === 'kill' ? {title: t('Kill {1}?', question.name), description: t('It stops for good and leaves the swarm. Its chat and posts stay.'), action: t('Kill')}
        : question?.kind === 'archive' ? ARCHIVE_QUESTION() : undefined}
      onAnswer={answer}
    />
  );
  const dialogs = (
    <>
      {confirm}
      {isAdding && !isArchived ? (
        <AddWorkerDialog members={swarm.members} models={models} onClose={() => setAdding(false)}
          onAdd={input => client.addMember(swarmId, input).then(() => Promise.all([readDetail(), catchUp()])).then(() => {})} />
      ) : null}
    </>
  );
  if (isPanel) {
    return (
      <div className="swarm-board swarm-board--panel" data-tab={tab}>
        <div className="swarm-board__head">
          <div className="swarm-board__title-row">
            <div className="app-name swarm-board__name">{name}</div>
            {actions}
          </div>
          {meta}
        </div>
        {body}
        {dialogs}
      </div>
    );
  }
  return (
    <>
      <header className="app-bar">
        {crumbs}
        {actions}
      </header>
      <div className="app-column swarm-page swarm-board" data-tab={tab}>
        <div className="app-project-heading">
          <div className="app-name">
            <span className="swarm-board__mark" aria-hidden><Network size={24} strokeWidth={1.75} /></span>
            {name}
          </div>
          {meta}
        </div>
        {body}
      </div>
      {dialogs}
    </>
  );
}
