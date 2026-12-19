import {Bot, ChevronRight} from 'lucide-react';
import {createContext, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode} from 'react';
import {MarkTile, ProviderLogo} from '../../kit/ProviderLogo.tsx';
import {Spinner} from '../../settings/kit/Kit.tsx';
import {t} from '../../strings/t.ts';
import {modelOf, providerName, type AvailableModel} from '../composer/models.ts';
import type {Row, ToolStep} from '../rows.ts';
import {workDone} from '../steps.ts';
import type {Chat} from '../session/store.ts';
import {activityLine, callTitle, useLiveToolCalls} from './live-activity.ts';
import {itemForStep, duration, isSpawn, itemsOf, subagentTitle, taskOf, trackedOf, type PreviewItem, type SubagentItem, type Tracked} from './subagents.ts';

/** What the page gives for sub-agents: their preview items, their live tool calls, and opening one. */
export type SubagentSource = {
  previews(sessionIds: readonly string[]): Promise<PreviewItem[]>;
  liveToolCalls(sessionId: string): Promise<unknown>;
  /** The side panel's Sub-agents with this one chosen, or the sub-agent's own chat. */
  open?(sessionId: string): void;
};
type Subagents = {items: ReadonlyMap<string, SubagentItem>; models: readonly AvailableModel[] | undefined; source: SubagentSource};
export const SubagentsContext = createContext<Subagents | undefined>(undefined);

const PREVIEWS_MS = 1_000;
/** A row's mark is its model's tile at the model menus' size. */
const MARK_SIZE = 18;

/** The spawns the transcript shows, by the chat each names, with what its call said. */
function spawnsOf(rows: readonly Row[]): Tracked[] {
  const found: Tracked[] = [];
  for (const row of rows)
    if (row.type === 'assistant-activity')
      for (const item of row.items)
        if (item.kind === 'steps')
          for (const step of item.steps) {
            const id = step.kind === 'tool' && isSpawn(step) ? taskOf(step) : undefined;
            if (id) found.push({sessionId: id, description: String((step as ToolStep).arguments.description ?? '') || undefined});
          }
  return found;
}

/** Keep the spawn list stable across frames that only change message content. */
function useSpawns(chat: Chat): readonly Tracked[] {
  const seen = useRef<{rows: readonly Row[]; spawns: readonly Tracked[]}>(undefined);
  return useSyncExternalStore(chat.transcript.subscribe, () => {
    const {rows} = chat.transcript.get();
    const previous = seen.current;
    if (previous?.rows === rows) return previous.spawns;
    const next = spawnsOf(rows);
    const same = previous && previous.spawns.length === next.length && next.every((spawn, index) =>
      spawn.sessionId === previous.spawns[index]!.sessionId && spawn.description === previous.spawns[index]!.description);
    const spawns = same ? previous.spawns : next;
    seen.current = {rows, spawns};
    return spawns;
  });
}

/** The chat's sub-agents: those it tracks and those its transcript names, brought up to date every second while any runs and the page is visible. */
export function useSubagents(chat: Chat, source: SubagentSource | undefined): Subagents | undefined {
  const toolState = useSyncExternalStore(chat.session.subscribe, () => chat.session.get()?.toolState);
  const spawns = useSpawns(chat);
  const models = useSyncExternalStore(chat.models.subscribe, chat.models.get);
  const tracked = useMemo(() => {
    const known = trackedOf(toolState);
    const ids = new Set(known.map(each => each.sessionId));
    return [...known, ...spawns.filter(each => !ids.has(each.sessionId) && ids.add(each.sessionId))];
  }, [toolState, spawns]);
  const [previews, setPreviews] = useState<PreviewItem[]>([]);
  const items = useMemo(() => itemsOf(tracked, previews), [tracked, previews]);
  const isAnyRunning = [...items.values()].some(item => item.isRunning);
  const ids = tracked.map(each => each.sessionId);
  const key = ids.join(' ');
  useEffect(() => {
    if (!source || !ids.length) return;
    let current = true, reading = false;
    const read = async () => {
      if (reading) return;
      reading = true;
      try {
        const latest = await source.previews(ids);
        if (current) setPreviews(latest);
      } catch {
        // A temporarily disconnected chat keeps its last known preview.
      } finally {
        reading = false;
      }
    };
    void read();
    const timer = isAnyRunning ? setInterval(() => { if (document.visibilityState === 'visible') void read(); }, PREVIEWS_MS) : undefined;
    return () => { current = false; clearInterval(timer); };
  }, [key, isAnyRunning, source]);
  return useMemo(() => (source ? {items, models, source} : undefined), [items, models, source]);
}

/** The sub-agents for what it holds, the transcript: only the rows that read them are drawn again when they change. */
export function SubagentsProvider({chat, source, children}: {chat: Chat; source: SubagentSource | undefined; children: ReactNode}) {
  return <SubagentsContext value={useSubagents(chat, source)}>{children}</SubagentsContext>;
}

/** Seconds since `from`, ticking every second while the page is visible. */
export function useTimer(from: number | undefined, isRunning: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!isRunning) return;
    const timer = setInterval(() => (document.visibilityState === 'visible' ? setNow(Date.now()) : undefined), 1_000);
    return () => clearInterval(timer);
  }, [isRunning]);
  return from === undefined ? 0 : now - from;
}

export const ago = (time: number, now: number): string => {
  const seconds = Math.round((time - now) / 1000);
  const [value, unit] = Math.abs(seconds) < 60 ? [seconds, 'second'] : Math.abs(seconds) < 3_600 ? [Math.round(seconds / 60), 'minute'] : Math.abs(seconds) < 86_400 ? [Math.round(seconds / 3_600), 'hour'] : [Math.round(seconds / 86_400), 'day'];
  return new Intl.RelativeTimeFormat(undefined, {numeric: 'auto', style: 'narrow'}).format(value, unit as Intl.RelativeTimeFormatUnit);
};

type Model = {provider: string; modelId: string};

/** A model's short name from the available models, else its id. */
const nameOf = (model: Model, models: readonly AvailableModel[] | undefined): string => {
  const known = modelOf(models, model);
  return known?.shortName ?? known?.name ?? model.modelId;
};

/** A model as a badge: its provider's logo and its name. */
export function ModelBadge({model, models}: {model: Model; models: readonly AvailableModel[] | undefined}) {
  return (
    <span className="chat-subagent__model" dir="ltr" aria-label={`${t('Selected model')} ${model.provider}/${model.modelId}`}>
      <ProviderLogo provider={model.provider} size={12} isPlain />
      {nameOf(model, models)}
    </span>
  );
}

/** A live timer while it runs, else how long ago it last moved. */
export function Elapsed({from, updatedAt, isRunning}: {from: number | undefined; updatedAt: number | undefined; isRunning: boolean}) {
  const worked = useTimer(from, isRunning);
  return <span>{isRunning ? duration(worked) : updatedAt ? ago(updatedAt, Date.now()) : ''}</span>;
}

function Meta({item, models}: {item: SubagentItem; models: readonly AvailableModel[] | undefined}) {
  const label = item.cliProvider ? providerName(item.cliProvider) : item.model && nameOf(item.model, models);
  return (
    <span className="chat-subagent__meta" data-find-ignore>
      {label ? <span className="chat-subagent__model" dir="ltr" title={item.model ? nameOf(item.model, models) : undefined}>{label}</span> : null}
      {label ? <span aria-hidden>·</span> : null}
      <Elapsed from={item.startedAt} updatedAt={item.updatedAt} isRunning={item.isRunning} />
      {item.isRunning ? <Spinner /> : null}
    </span>
  );
}

function liveAction(item: SubagentItem, id: string): string | undefined {
  const last = item.work?.at(-1);
  const name = item.latestAction || last?.name;
  if (!name) return undefined;
  return callTitle({type: 'toolCall', id, name, arguments: last?.name === name ? last.arguments : undefined});
}

export function SubagentRow({step}: {step: ToolStep}) {
  const subagents = useContext(SubagentsContext);
  const id = taskOf(step);
  const item = itemForStep(step, subagents?.items);
  const calls = useLiveToolCalls(() => subagents!.source.liveToolCalls(id!), !!id && !!subagents && item?.isRunning === true);
  const open = id && subagents?.source.open ? () => subagents.source.open!(id) : undefined;
  const title = subagentTitle(step, item?.description);
  const [expanded, setExpanded] = useState(false);
  const report = !id && item?.lastText;
  const did = item?.work && !item.isRunning && !item.hasFailed ? workDone(item.work, step.id) : '';
  const currentAction = item?.isRunning ? liveAction(item, step.id) : undefined;
  const activity = item?.interrupted ? t('Stopped') : currentAction || did ||
    (item && activityLine({isRunning: item.isRunning, calls, hasFailed: item.hasFailed, lastText: item.lastText}));
  const inspect = open ?? (report ? () => setExpanded(value => !value) : undefined);
  const Tag = inspect ? 'button' : 'div';
  return (
    <li className="chat-subagent">
      <Tag type={inspect ? 'button' : undefined} className="chat-subagent__row" aria-expanded={report ? expanded : undefined} onClick={inspect}>
        {item?.model ? <ProviderLogo provider={item.model.provider} size={MARK_SIZE} /> : <MarkTile size={MARK_SIZE} icon={Bot} />}
        <span className="chat-subagent__body">
          <span className="chat-subagent__line">
            <span className="chat-subagent__title">{title}</span>
            {report ? <ChevronRight size={14} strokeWidth={1.75} aria-hidden /> : null}
            {item ? <Meta item={item} models={subagents?.models} /> : null}
          </span>
          {item ? <span className="chat-agent-activity" data-find-ignore data-running={item.isRunning || undefined} title={did || undefined}>{activity || t('Completed')}</span> : null}
        </span>
      </Tag>
      {expanded && report ? <div className="chat-thinking chat-subagent__report">{report}</div> : null}
    </li>
  );
}

/** Worker state belongs to the turn's activity disclosure, including children from earlier assistant messages. */
export function subagentSummary(steps: readonly ToolStep[], items: ReadonlyMap<string, SubagentItem> | undefined) {
  let running = 0, failed = 0, stopped = 0, activity = '';
  for (const step of steps) {
    const item = itemForStep(step, items);
    if (item?.interrupted) stopped++;
    else if (item?.isRunning ?? (step.state === 'running')) {
      running++;
      activity = (item && liveAction(item, step.id)) || subagentTitle(step, item?.description);
    } else if (step.state === 'error' || item?.hasFailed) failed++;
  }
  const done = steps.length - running - failed - stopped;
  const title = steps.length === 1 ? t('1 subagent') : t('{1} subagents', steps.length);
  return {running, activity: running === 1 ? activity : '', counts: steps.length
    ? [title, running && t('{1} running', running), done && t('{1} done', done), stopped && t('{1} stopped', stopped), failed && t('{1} failed', failed)].filter(Boolean).join(' · ') : ''};
}
