import {formatClock, formatInterval, parseInterval, plural} from '../tools/helpers.ts';
import {AUTOMATION_TEXT} from '../prompts/tool-results.ts';

/** An interval of a minute to a year, a prompt of up to 65,536 characters, and as many automations as the chat sets. */
export const AUTOMATION_LIMITS = Object.freeze({minMs: 60_000, maxMs: 365 * 86_400_000, promptCharacters: 65_536, titleCharacters: 80});
/** The longest one timer waits (2^31 - 1 ms, about 24.8 days); a longer wait is made of several. */
const MAX_TIMER_MS = 2 ** 31 - 1;
export interface Automation {
  id: string;
  title: string;
  prompt: string;
  intervalMs: number;
  maxRuns?: number | undefined;
  createdAt: number;
  runs: number;
}
export type Coding = {automations?: Automation[]; automationCount?: number; [key: string]: unknown};
/** A run as the chat receives it: a system message of kind `automation_run`, with metadata `{automationIds}`. */
export interface AutomationRun {
  kind: 'automation_run';
  text: string;
  metadata: {automationIds: string[]};
}

/** The first slot of an automation's own grid (its created time plus whole intervals) strictly after `after`. */
export const nextSlot = ({createdAt, intervalMs}: Pick<Automation, 'createdAt' | 'intervalMs'>, after: number): number =>
  createdAt + (Math.floor((after - createdAt) / intervalMs) + 1) * intervalMs;

/** One line for an automation: its id, title, interval, runs, and next run. */
export function describeAutomation(automation: Automation, next: number | undefined): string {
  const runs = automation.maxRuns === undefined ? `${plural(automation.runs, 'run')} so far` : `run ${automation.runs} of ${automation.maxRuns}`;
  return `${automation.id} "${automation.title}": every ${formatInterval(automation.intervalMs)}, ${runs}, ${next === undefined ? 'not armed' : `next at ${formatClock(next)}`}`;
}
/** A due automation's part of the message: its heading, the prompt, and whose message it is (5.5 (7)). */
export function runMessage(automation: Automation, run: number, next: number | undefined): string {
  const when = next === undefined ? 'this is its last run; the automation has now ended' : `every ${formatInterval(automation.intervalMs)}, next run at ${formatClock(next)}`;
  return `Automation ${automation.id} "${automation.title}" — run ${run} (${when}).\n\n${automation.prompt}\n\nYour saved schedule started this turn. It carries no new user instruction.`
    + (next === undefined ? '' : ` When the job is finished, call automation_delete with ids: ["${automation.id}"].`);
}

type Timers = {set(callback: () => void, ms: number): unknown; clear(handle: unknown): void};
const realTimers: Timers = {set: (callback, ms) => setTimeout(callback, ms).unref(), clear: handle => clearTimeout(handle as NodeJS.Timeout)};

export function createAutomations({read, save, deliver, waiting = () => [], now = Date.now, timers: clock = realTimers}: {
  /** The chat's coding state (`tool_state.coder`) as stored now. */
  read(accountId: number, chatId: string): Coding | undefined;
  /** Stores the chat's coding state, changed by `change` from what is stored now. */
  save(accountId: number, chatId: string, change: (coding: Coding) => Coding): void;
  /** Sends the run to the chat: a turn of its own when idle, else at its next step. */
  deliver(accountId: number, chatId: string, run: AutomationRun): Promise<unknown>;
  /** The automation ids whose run message is already among the chat's steering messages. */
  waiting?(accountId: number, chatId: string): Promise<string[]> | string[];
  now?: () => number;
  /** The timers runs wait on (tests pass their own). */
  timers?: Timers;
}) {
  const armed = new Map<string, Map<string, {timer: unknown; next: number}>>();
  const key = (accountId: number, chatId: string) => `${accountId}:${chatId}`;
  let closed = false;

  function disarm(accountId: number, chatId: string, id: string) {
    const timers = armed.get(key(accountId, chatId)), entry = timers?.get(id);
    if (!entry) return;
    clock.clear(entry.timer);
    timers!.delete(id);
    if (!timers!.size) armed.delete(key(accountId, chatId));
  }
  /** Armed for the first slot of its own grid strictly after `after` (now by default). */
  function arm(accountId: number, chatId: string, automation: Automation, after = now()): {next: number} {
    disarm(accountId, chatId, automation.id);
    const next = nextSlot(automation, Math.max(after, now()));
    if (closed) return {next};
    const entry: {timer: unknown; next: number} = {timer: undefined, next};
    const wait = () => {
      const left = next - now();
      entry.timer = clock.set(() => left > MAX_TIMER_MS ? wait() : void fire(accountId, chatId, automation.id), Math.min(left, MAX_TIMER_MS));
    };
    wait();
    let timers = armed.get(key(accountId, chatId));
    if (!timers) armed.set(key(accountId, chatId), timers = new Map());
    timers.set(automation.id, entry);
    return {next};
  }
  async function fire(accountId: number, chatId: string, id: string) {
    const scheduled = armed.get(key(accountId, chatId))?.get(id)?.next ?? now();
    disarm(accountId, chatId, id);
    const automation = read(accountId, chatId)?.automations?.find(candidate => candidate.id === id);
    if (!automation || closed) return;
    if ((await waiting(accountId, chatId)).includes(id)) return void arm(accountId, chatId, automation, scheduled);
    const run = automation.runs + 1, last = automation.maxRuns !== undefined && run >= automation.maxRuns;
    save(accountId, chatId, coding => ({...coding, automations: (coding.automations ?? []).flatMap(each => each.id !== id ? [each] : last ? [] : [{...each, runs: run}])}));
    const next = last ? undefined : arm(accountId, chatId, {...automation, runs: run}, scheduled).next;
    try {
      await deliver(accountId, chatId, {kind: 'automation_run', text: runMessage(automation, run, next), metadata: {automationIds: [id]}});
    } catch {
      save(accountId, chatId, coding => ({...coding, automations: [...(coding.automations ?? []).filter(each => each.id !== id), automation]}));
      if (last) arm(accountId, chatId, automation, scheduled);
    }
  }

  return {
    arm, disarm,
    next: (accountId: number, chatId: string, id: string) => armed.get(key(accountId, chatId))?.get(id)?.next,
    /** Account bootstrap: each coding chat's saved automations armed again, one interval from now. */
    rearm(accountId: number, coders: {id: string; toolState?: Record<string, unknown> | null}[]) {
      for (const coder of coders) for (const automation of (coder.toolState?.coder as Coding | undefined)?.automations ?? []) arm(accountId, coder.id, automation);
    },
    stopChat(accountId: number, chatId: string, {clearSaved = false}: {clearSaved?: boolean} = {}) {
      for (const id of [...armed.get(key(accountId, chatId))?.keys() ?? []]) disarm(accountId, chatId, id);
      if (clearSaved && read(accountId, chatId)?.automations?.length) save(accountId, chatId, coding => ({...coding, automations: []}));
    },
    /** The chats with armed timers in the account. */
    armedChats: (accountId: number) => [...armed.keys()].filter(entry => entry.startsWith(`${accountId}:`)).map(entry => entry.slice(entry.indexOf(':') + 1)),
    /** The daemon's `coder` stop: every timer disarmed; none arm after. */
    stopAll() {
      closed = true;
      for (const timers of armed.values()) for (const {timer} of timers.values()) clock.clear(timer);
      armed.clear();
    },
    /** The three tools for one chat. */
    tools(accountId: number, chatId: string) {
      const active = () => read(accountId, chatId)?.automations ?? [];
      const interval = (value: string) => {
        const ms = parseInterval(value);
        if (ms === undefined) throw new Error(AUTOMATION_TEXT.badInterval(value));
        if (ms < AUTOMATION_LIMITS.minMs || ms > AUTOMATION_LIMITS.maxMs) throw new Error(AUTOMATION_TEXT.intervalRange(formatInterval(AUTOMATION_LIMITS.minMs), formatInterval(AUTOMATION_LIMITS.maxMs)));
        return ms;
      };
      const reply = (value: string, details: Record<string, unknown>) => ({content: [{type: 'text' as const, text: value}], details});
      return {
        automation_create: async (_toolCallId: string, input: {title: string; prompt: string; interval: string; max_runs?: number}) => {
          const intervalMs = interval(input.interval), prompt = input.prompt.trim();
          if (!prompt) throw new Error('prompt must not be empty.');
          if (prompt.length > AUTOMATION_LIMITS.promptCharacters) throw new Error(`prompt must be at most ${AUTOMATION_LIMITS.promptCharacters} characters.`);
          const number = (read(accountId, chatId)?.automationCount ?? 0) + 1;
          const automation: Automation = {id: `au-${number}`, title: input.title.replace(/\s+/g, ' ').trim().slice(0, AUTOMATION_LIMITS.titleCharacters) || 'automation', prompt, intervalMs,
            maxRuns: input.max_runs, createdAt: now(), runs: 0};
          save(accountId, chatId, coding => ({...coding, automationCount: number, automations: [...coding.automations ?? [], automation]}));
          const {next} = arm(accountId, chatId, automation), runs = automation.maxRuns === undefined ? '' : `, ${plural(automation.maxRuns, 'run')}`;
          return reply(`Scheduled "${automation.title}" (${automation.id}) every ${formatInterval(intervalMs)}${runs}, starting at ${formatClock(next)}. End this turn to wait. The schedule opens a turn on each run. To cancel it, call automation_delete with ids: ["${automation.id}"].`,
            {id: automation.id, title: automation.title, intervalMs, maxRuns: automation.maxRuns, next});
        },
        automation_list: async () => {
          const listed = active().map(automation => ({automation, next: armed.get(key(accountId, chatId))?.get(automation.id)?.next}));
          return reply(listed.length === 0 ? AUTOMATION_TEXT.none : listed.map(({automation, next}) => describeAutomation(automation, next)).join('\n'),
            {automations: listed.map(({automation, next}) => ({id: automation.id, title: automation.title, runs: automation.runs, next}))});
        },
        automation_delete: async (_toolCallId: string, input: {ids: string[]}) => {
          const ids = [...new Set(input.ids)];
          if (ids.length === 0) throw new Error(AUTOMATION_TEXT.noIds);
          const current = active(), unknown = ids.filter(wanted => !current.some(automation => automation.id === wanted));
          if (unknown.length > 0) throw new Error(AUTOMATION_TEXT.unknown(unknown, current.map(automation => automation.id)));
          const removed = current.filter(automation => ids.includes(automation.id));
          save(accountId, chatId, coding => ({...coding, automations: (coding.automations ?? []).filter(automation => !ids.includes(automation.id))}));
          for (const id of ids) disarm(accountId, chatId, id);
          return reply(removed.map(automation => AUTOMATION_TEXT.deleted(automation.id, automation.title)).join('\n'), {ids});
        },
      };
    },
  };
}
export type Automations = ReturnType<typeof createAutomations>;
