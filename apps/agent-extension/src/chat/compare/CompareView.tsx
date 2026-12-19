// A message compared across models, side by side: one column a chat, each with its model, its state, what it has
// answered so far as the chat's own transcript draws it, and its time and cost. From a column the person opens that
// chat to go on with it, or keeps it and archives the rest. A narrow page shows one column at a time, with the models
// as tabs over it.
import '../view/chat.css';
import './compare.css';
import {LoadingRows} from '../LoadingRows.tsx';
import {Skeleton} from '../../settings/kit/Kit.tsx';
import {Check, CircleAlert, CircleStop, Hand, LoaderCircle} from 'lucide-react';
import {useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode} from 'react';
import type {Subscribe} from '../../platform/event-bus.ts';
import {ProviderLogo} from '../../kit/ProviderLogo.tsx';
import {modelOf} from '../composer/models.ts';
import type {Chat, ComparedFailure} from '../session/store.ts';
import {Conversation} from '../view/Conversation.tsx';
import {workedFor} from '../view/turns.ts';
import {VisualChatContext} from '../visual/context.ts';
import {ProviderQuestions, SuspensionCard} from '../composer/view/Suspension.tsx';
import {ErrorActionsContext, errorActionsOf} from '../view/row-actions.ts';
import {SubagentsContext, useSubagents, type SubagentSource} from '../view/SubagentRows.tsx';
import {moveBetweenTabs} from '../../kit/tabs.ts';
import {t, tSense} from '../../strings/t.ts';
import {answerRows, columnState, costLabel, promptOf, showsBranches, STATE_WORDS, workedMs, type ColumnState, type ComparedChat} from './compare.ts';

export type CompareHost = {
  /** The group's chats not archived, in the order their models were chosen. */
  read(): Promise<ComparedChat[]>;
  /** A store for one of them, opened. */
  openedChat(chatId: string): Chat;
  /** Opens one to go on with it. */
  openChat(chatId: string): void;
  /** Archives these chats. */
  archive(chatIds: readonly string[]): Promise<void>;
  /** The daemon's events, so a chat archived or deleted elsewhere leaves the view. */
  subscribe?: Subscribe | undefined;
  /** Opens a Settings page by its path, where the page can: a column's error offers Open Models. */
  openSettings?: (path: string) => void;
  settingsHref?: (path: string) => string;
  /** The columns' sub-agents. */
  subagents?: SubagentSource;
};

/** Below this width a page shows one column at a time: two would each be narrower than a readable answer. */
const NARROW_BELOW_PX = 600;
const STATE_ICONS = {working: LoaderCircle, waiting: Hand, failed: CircleAlert, stopped: CircleStop, done: Check} as const;

const useSlice = <Value,>(slice: {get(): Value; subscribe(listener: () => void): () => void}) => useSyncExternalStore(slice.subscribe, slice.get);

/** Ticks once a second while `isOn`. */
function useNow(isOn: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!isOn) return;
    const tick = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(tick);
  }, [isOn]);
  return now;
}

/** A column's model, live state, time and cost, from its chat's store. */
function useColumn(chat: Chat) {
  const session = useSlice(chat.session);
  const models = useSlice(chat.models);
  const transcript = useSlice(chat.transcript);
  const state = columnState(session?.status, transcript.stream.isStreaming);
  const now = useNow(state === 'working');
  const messages = transcript.stream.messages;
  const model = session?.model;
  return {
    session,
    transcript,
    state,
    name: modelOf(models, model)?.name ?? model?.modelId ?? '',
    provider: model?.provider,
    time: workedMs(messages, state === 'working', now),
    cost: useMemo(() => costLabel(messages), [messages]),
  };
}

function StateLine({state, time, cost}: {state: ColumnState; time: number | undefined; cost: string | undefined}) {
  const Icon = STATE_ICONS[state];
  const shown = [STATE_WORDS[state], time !== undefined && state !== 'waiting' ? workedFor(time) : undefined, state === 'working' ? undefined : cost].filter(Boolean).join(' · ');
  return (
    <span className="compare-state" data-state={state} role="status">
      <Icon size={12} strokeWidth={2} aria-hidden />
      {shown}
    </span>
  );
}

function Column({chat, branch, isShown, others, host, notify}: {chat: Chat; branch: string | null | undefined; isShown: boolean; others: readonly string[]; host: CompareHost; notify(text: string): void}) {
  const {session, transcript, state, name, provider, time, cost} = useColumn(chat);
  const {answering, notice} = useSlice(chat.composer);
  // What the chat waits on, as its own composer shows it: answered here as there.
  const waiting = session?.status === 'suspended' && session.suspension ? session.suspension : undefined;
  const [isKeeping, setKeeping] = useState(false);
  const id = session?.id;
  const rows = useMemo(() => answerRows(transcript.rows), [transcript.rows]);
  const subagents = useSubagents(chat, host.subagents);
  const errorActions = useMemo(() => errorActionsOf(chat, host), [chat, host.openSettings, host.settingsHref]);
  const keep = async () => {
    if (!id) return;
    setKeeping(true);
    try {
      await host.archive(others);
      host.openChat(id);
    } catch (failure) {
      notify(failure instanceof Error && failure.message ? failure.message : t('Couldn’t archive the other chats.'));
      setKeeping(false);
    }
  };
  return (
    <section className="compare-column" aria-label={name} hidden={!isShown} data-state={state} data-chat-region>
      <header className="compare-column__head">
        <span className="compare-column__model">
          {provider ? <ProviderLogo provider={provider} size={20} /> : null}
          <span className="compare-column__name" title={name}>{name}</span>
        </span>
        <StateLine state={state} time={time} cost={cost} />
        {branch ? <span className="compare-column__branch" title={branch}>{branch}</span> : null}
      </header>
      <VisualChatContext value={id}>
        <div className="compare-column__body">
          <ErrorActionsContext value={errorActions}>
            <SubagentsContext value={subagents}>
              <Conversation rows={rows} isStreaming={state === 'working'} suspension={session?.suspension ?? undefined} initialViewport={480} />
            </SubagentsContext>
          </ErrorActionsContext>
        </div>
        <ProviderQuestions chat={chat} />
        {waiting ? (
          <div className="compare-column__waiting">
            <SuspensionCard chat={chat} waiting={waiting} isAnswering={answering} />
          </div>
        ) : null}
      </VisualChatContext>
      {notice ? (
        <p className="compare-column__notice" role="alert">
          {notice}
        </p>
      ) : null}
      <footer className="compare-column__foot">
        <button type="button" className="kit-button kit-button--outline kit-button--xs kit-button--pill" disabled={!id} onClick={() => id && host.openChat(id)}>
          {t('Open')}
        </button>
        {others.length ? (
          <button type="button" className="kit-button kit-button--ghost kit-button--xs kit-button--pill" disabled={!id || isKeeping} aria-busy={isKeeping || undefined} title={t('Keep this chat and archive the others')} onClick={() => void keep()}>
            {t('Keep this one')}
          </button>
        ) : null}
      </footer>
    </section>
  );
}

/** A model's tab over the narrow view's one column. */
function Tab({chat, isSelected, onSelect}: {chat: Chat; isSelected: boolean; onSelect(): void}) {
  const {state, name, provider} = useColumn(chat);
  const Icon = STATE_ICONS[state];
  return (
    <button type="button" role="tab" aria-selected={isSelected} tabIndex={isSelected ? 0 : -1} className="compare-tab" data-state={state} onClick={onSelect}>
      {provider ? <ProviderLogo provider={provider} size={16} /> : null}
      <span className="compare-tab__name">{name}</span>
      <Icon className="compare-tab__state" size={12} strokeWidth={2} role="img" aria-label={STATE_WORDS[state]} />
    </button>
  );
}

/** The message, said once over the columns. */
function Prompt({chat}: {chat: Chat}) {
  const rows = useSyncExternalStore(chat.transcript.subscribe, () => chat.transcript.get().rows);
  const prompt = promptOf(rows);
  return <h1 className="compare__prompt" title={prompt}>{prompt ?? t('Compare')}</h1>;
}

/** `start` and `end`: the page's own controls at the header's two ends. */
export function CompareView({host, failures = [], start, end}: {host: CompareHost; failures?: readonly ComparedFailure[]; start?: ReactNode; end?: ReactNode}) {
  const [chats, setChats] = useState<ComparedChat[]>();
  // What could not start, and anything that failed here since: said once over the columns until dismissed.
  const [notices, setNotices] = useState(() => failures.map(each => t('{1} didn’t start: {2}', each.name, each.error)));
  const notify = (text: string) => setNotices(shown => [...shown, text]);
  const [selected, setSelected] = useState<string>();
  const [asked, setAsked] = useState(0);
  const view = useRef<HTMLDivElement>(null);
  const [isNarrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    const node = view.current;
    if (!node) return;
    const measure = () => setNarrow(node.clientWidth < NARROW_BELOW_PX);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    let isCurrent = true;
    void host.read().then(read => isCurrent && setChats(read), failure => isCurrent && (setChats(current => current ?? []), notify(failure instanceof Error && failure.message ? failure.message : t('Couldn’t load these chats.'))));
    return () => void (isCurrent = false);
  }, [asked]);
  // One of the group's chats archived or deleted elsewhere leaves the view.
  const ids = chats?.map(chat => chat.id).join(' ') ?? '';
  useEffect(() => {
    if (!host.subscribe) return;
    return host.subscribe(['session:updated', 'session:deleted'], ({name, data}) => {
      const session = data.session as {archivedAt?: unknown} | undefined;
      if (ids.split(' ').includes(String(data.sessionId)) && (name === 'session:deleted' || session?.archivedAt)) setAsked(count => count + 1);
    });
  }, [ids]);
  // One store a chat, opened as it joins the view and closed as it leaves.
  const stores = useRef(new Map<string, Chat>());
  const [, storesChanged] = useState(0);
  useEffect(() => {
    if (!chats) return;
    for (const [id, store] of stores.current) if (!chats.some(chat => chat.id === id)) (store.close(), stores.current.delete(id));
    for (const chat of chats) if (!stores.current.has(chat.id)) stores.current.set(chat.id, host.openedChat(chat.id));
    storesChanged(count => count + 1);
  }, [ids]);
  // Closed and forgotten on unmount, so a remount (React's StrictMode check) opens fresh stores rather than closed ones.
  useEffect(() => () => {
    stores.current.forEach(store => store.close());
    stores.current.clear();
  }, []);
  const shown = (chats ?? []).flatMap(chat => (stores.current.has(chat.id) ? [{chat, store: stores.current.get(chat.id)!}] : []));
  const current = shown.find(each => each.chat.id === selected) ?? shown[0];
  const branches = showsBranches(chats ?? []);
  return (
    <div ref={view} className="compare" data-narrow={isNarrow || undefined}>
      <header className="compare__header">
        {start}
        {shown[0] ? <Prompt chat={shown[0].store} /> : <h1 className="compare__prompt">{t('Compare')}</h1>}
        {shown.length ? <span className="compare__count">{tSense('count', '{1} models', shown.length)}</span> : null}
        {end}
      </header>
      {notices.length ? (
        <p className="compare__notice" role="alert">
          {notices.join(' ')}
          <button type="button" className="kit-button kit-button--ghost kit-button--xs" onClick={() => setNotices([])}>
            {t('Dismiss')}
          </button>
        </p>
      ) : null}
      {chats?.some(chat => chat.trigger.compare.plans) ? (
        <p className="compare__note">{t('This Project’s folder isn’t a git repository, so each model plans here instead of editing the same files. Open one to carry out its plan.')}</p>
      ) : null}
      {isNarrow && shown.length > 1 ? (
        <div className="compare__tabs" role="tablist" aria-label={t('Models')} onKeyDown={event => moveBetweenTabs(event, shown.map(each => each.chat.id), current?.chat.id, setSelected)}>
          {shown.map(each => <Tab key={each.chat.id} chat={each.store} isSelected={each === current} onSelect={() => setSelected(each.chat.id)} />)}
        </div>
      ) : null}
      {chats === undefined || (chats.length && !shown.length) ? (
        <div className="compare__columns" aria-busy>
          {Array.from({length: isNarrow ? 1 : chats?.length || 2}, (_, index) => (
            <div className="compare-column" key={index}>
              <div className="compare-column__head"><Skeleton width="42%" height={14} /></div>
              <LoadingRows kind="messages" />
            </div>
          ))}
        </div>
      ) : !shown.length ? (
        <p className="compare__empty">{t('These chats were archived or deleted.')}</p>
      ) : (
        <div className="compare__columns">
          {shown.map(each => (
            <Column key={each.chat.id} chat={each.store} branch={branches ? each.chat.branch : undefined} isShown={!isNarrow || each === current} others={shown.filter(other => other !== each).map(other => other.chat.id)} host={host} notify={notify} />
          ))}
        </div>
      )}
    </div>
  );
}

export {CompareLink, type CompareLinkHost} from './CompareLink.tsx';
