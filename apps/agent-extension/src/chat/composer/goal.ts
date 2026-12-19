import {t} from '../../strings/t.ts';

export type GoalStatus = 'active' | 'paused' | 'blocked' | 'done';
export type GoalCause = 'user' | 'stopped' | 'rounds' | 'stalled' | 'restarted' | 'failed' | 'limit' | 'unusable' | 'check-failed' | 'idle' | 'budget' | 'ended';
export type Goal = {id: string; objective: string; status: GoalStatus; phase?: 'working' | 'checking' | 'waiting'; reason?: string; cause?: GoalCause; round: number; maxRounds?: number};
export type GoalCommand = {action: 'show'} | {action: 'set'; objective: string} | {action: 'pause' | 'resume' | 'clear'};

const STATUSES: readonly string[] = ['active', 'paused', 'blocked', 'done'];
/** The chat's goal, when its tool state holds a well-formed one. */
export function goalOf(toolState: unknown): Goal | undefined {
  const goal = (toolState as {goal?: Partial<Goal>} | null | undefined)?.goal;
  if (!goal || typeof goal.id !== 'string' || typeof goal.objective !== 'string' || !STATUSES.includes(goal.status as string)) return undefined;
  if (!Number.isInteger(goal.round) || (goal.maxRounds !== undefined && !Number.isInteger(goal.maxRounds))) return undefined;
  return goal as Goal;
}

/** What follows `/goal`: nothing shows the goal, `pause`, `resume` and `clear` control it, anything else sets it. */
export function goalCommand(rest: string): GoalCommand {
  const text = rest.trim(), word = text.toLowerCase();
  if (!text) return {action: 'show'};
  return word === 'pause' || word === 'resume' || word === 'clear' ? {action: word} : {action: 'set', objective: text};
}

/** Why Aux changed the goal, in the reader's words. */
export function causeText(goal: Pick<Goal, 'cause' | 'maxRounds'>): string | undefined {
  switch (goal.cause) {
    case 'user': return t('Paused by you');
    case 'stopped': return t('Stopped by you');
    case 'rounds': return goal.maxRounds === undefined ? t('Paused') : t('Reached the limit of {1} rounds', goal.maxRounds);
    case 'stalled': return t('Not making progress');
    case 'restarted': return t('Aux restarted while it worked');
    case 'failed': return t('The turn failed');
    case 'limit': return t('Usage limit reached');
    case 'unusable': return t('The check gave no usable answer');
    case 'check-failed': return t('The check failed');
    case 'idle': return t('Nothing ran for 30 minutes');
    case 'budget': return t('Codex’s token budget for it is spent');
    case 'ended': return t('Codex stopped before it was met');
    default: return undefined;
  }
}

/** The goal line's state word and its latest reason. */
export function goalState(goal: Goal): {state: string; detail: string | undefined} {
  const state = goal.status === 'done' ? t('Done') : goal.status === 'blocked' ? t('Blocked') : goal.status === 'paused' ? t('Paused') : goal.phase === 'checking' ? t('Checking') : t('Working');
  const why = causeText(goal), reason = goal.reason?.trim() || undefined;
  const detail = goal.phase === 'waiting' ? t('Waiting for background work') : why && reason && (goal.cause === 'stalled' || goal.cause === 'failed' || goal.cause === 'check-failed') ? `${why}: ${reason}` : why ?? reason;
  return {state, detail};
}
