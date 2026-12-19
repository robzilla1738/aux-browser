import {t} from '../../strings/t.ts';
import {hasModelId} from '../composer/models.ts';
import type {CliAgentActivity, CliAgentCall} from '../messages.ts';
import type {ToolStep} from '../rows.ts';

export const COLOURS = ['orange', 'yellow', 'green', 'sky', 'indigo', 'violet', 'pink', 'red'] as const;
export type Colour = (typeof COLOURS)[number] | 'mono';

/** A sub-agent as the parent tracks it. */
export type Tracked = {sessionId: string; description?: string; model?: {provider: string; modelId: string}; isRunning?: boolean; startedAt?: number; latestAction?: string; steps?: number; work?: CliAgentCall[]};
/** The fields of a chat's preview item a row reads. */
export type PreviewItem = {id: string; status?: string; model?: {provider?: string; modelId?: string} | null; updatedAt?: string; previewText?: string; latestRun?: {startedAt?: string; finishedAt?: string}};
/** A row's sub-agent: the tracked record brought up to date by its preview. `work`: a coding CLI's subagent's calls,
 * once it has ended. */
export type SubagentItem = {sessionId: string; description: string | undefined; model: {provider: string; modelId: string} | undefined; isRunning: boolean; hasFailed: boolean; startedAt: number | undefined; updatedAt: number | undefined; lastText: string | undefined; steps?: number; work?: CliAgentCall[]; latestAction?: string; cliProvider?: string; interrupted?: boolean};

const FAILED = ['errored', 'aborted'];

export function itemsOf(tracked: readonly Tracked[], previews: readonly PreviewItem[]): Map<string, SubagentItem> {
  const byId = new Map(previews.map(preview => [preview.id, preview]));
  return new Map(
    tracked.map(each => {
      const received = byId.get(each.sessionId);
      const preview = each.startedAt && received?.updatedAt && Date.parse(received.updatedAt) < each.startedAt ? undefined : received;
      const startedAt = Date.parse(preview?.latestRun?.startedAt ?? '') || each.startedAt;
      return [
        each.sessionId,
        {
          sessionId: each.sessionId,
          description: each.description,
          model: hasModelId(preview?.model) ? preview.model : hasModelId(each.model) ? each.model : undefined,
          isRunning: preview?.status ? ['running', 'suspended'].includes(preview.status) : each.isRunning === true,
          hasFailed: FAILED.includes(preview?.status ?? ''),
          ...(preview?.status === 'interrupted' ? {interrupted: true} : {}),
          startedAt,
          updatedAt: Date.parse(preview?.updatedAt ?? '') || undefined,
          lastText: preview?.previewText,
          ...(each.latestAction !== undefined && {latestAction: each.latestAction}),
          ...(each.steps !== undefined && {steps: each.steps}),
          ...(each.work && {work: each.work}),
        },
      ];
    }),
  );
}

/** The parent's tracked sub-agents, in the order they were started. */
export function trackedOf(toolState: unknown): Tracked[] {
  const subagents = (toolState as {subagent?: {subagents?: Record<string, unknown>}} | null | undefined)?.subagent?.subagents ?? {};
  return Object.values(subagents).filter((each): each is Tracked => typeof each === 'object' && each !== null && typeof (each as Tracked).sessionId === 'string');
}

export function cliItemOf(step: ToolStep): SubagentItem | undefined {
  const agent = (step.result?.details?.cliAgent as CliAgentActivity | undefined) ?? step.cliAgent;
  if (!agent || typeof agent !== 'object') return undefined;
  const lastText = (step.result?.content ?? []).flatMap(block => (block.type === 'text' ? [block.text] : [])).join('\n');
  return {sessionId: taskOf(step) ?? step.id, steps: agent.steps, description: String(step.arguments.description ?? '') || undefined, model: hasModelId(agent.model) ? agent.model : undefined, ...(agent.provider ? {cliProvider: agent.provider} : {}), ...(agent.interrupted ? {interrupted: true} : {}), isRunning: step.state === 'running' && agent.endedAt === undefined && !agent.interrupted, ...(agent.work ? {work: agent.work} : {}), ...(agent.latestAction ? {latestAction: agent.latestAction} : {}), hasFailed: step.state === 'error', startedAt: agent.startedAt, updatedAt: agent.endedAt, lastText};
}

/** The child session named by the spawn result or its first live update. */
export const taskOf = (step: ToolStep): string | undefined => {
  const live = step.cliAgent;
  const id = step.result?.details?.taskId ?? (live && 'taskId' in live ? live.taskId : undefined);
  return typeof id === 'string' ? id : undefined;
};

/** Live activity can precede the first preview, or finish between two preview polls. */
export function itemForStep(step: ToolStep, items: ReadonlyMap<string, SubagentItem> | undefined): SubagentItem | undefined {
  const id = taskOf(step);
  const tracked = id ? items?.get(id) : undefined;
  if (!tracked) return cliItemOf(step);
  const live = step.cliAgent;
  if (!live) return tracked;
  return {
    ...tracked,
    latestAction: live.latestAction ?? tracked.latestAction,
    steps: live.steps ?? tracked.steps,
    work: live.work ?? tracked.work,
    startedAt: tracked.startedAt ?? live.startedAt,
    updatedAt: live.endedAt ?? tracked.updatedAt,
    interrupted: live.interrupted ?? tracked.interrupted,
    isRunning: live.endedAt === undefined && !(live.interrupted ?? tracked.interrupted) && (step.state === 'running' || tracked.isRunning),
  };
}

export const isSpawn = (step: ToolStep): boolean => step.name === 'subagent' && step.arguments.action === 'spawn';
export const subagentTitle = (step: ToolStep, description?: string): string =>
  description ?? (String(step.arguments.description ?? '') || t('Subagent'));

const hashOf = (id: string): number => {
  let hash = 0;
  for (let index = 0; index < id.length; index++) hash = (hash * 31 + id.charCodeAt(index)) >>> 0;
  return hash % COLOURS.length;
};

/** Each sub-agent's colour, in list order: the first from its own that no earlier one has, else its own. */
export function coloursOf(ids: readonly string[]): Map<string, Colour> {
  const taken = new Set<Colour>();
  const colours = new Map<string, Colour>();
  for (const id of ids) {
    const own = hashOf(id);
    const free = COLOURS.map((_, step) => COLOURS[(own + step) % COLOURS.length]!).find(colour => !taken.has(colour));
    const colour = free ?? COLOURS[own]!;
    taken.add(colour);
    colours.set(id, colour);
  }
  return colours;
}

export function duration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const [days, hours, minutes] = [Math.floor(seconds / 86_400), Math.floor(seconds / 3_600) % 24, Math.floor(seconds / 60) % 60];
  if (days) return `${days}d ${hours}h ${minutes}m`;
  if (hours) return `${hours}h ${minutes}m`;
  if (minutes) return `${minutes}m ${seconds % 60}s`;
  return `${seconds}s`;
}
