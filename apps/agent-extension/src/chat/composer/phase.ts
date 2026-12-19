import {t} from '../../strings/t.ts';

export type Phase = 'idle' | 'sending' | 'stopping' | 'ending' | 'disposed';
export type PhaseEvent = 'send' | 'stop' | 'sent' | 'stopped' | 'failed' | 'ended' | 'timeout';

const MOVES: Record<Exclude<Phase, 'disposed'>, Partial<Record<PhaseEvent, Phase>>> = {
  idle: {send: 'sending', stop: 'stopping'},
  sending: {send: 'sending', stop: 'stopping', sent: 'idle', failed: 'idle'},
  stopping: {send: 'sending', stop: 'stopping', stopped: 'ending', failed: 'idle', timeout: 'idle'},
  ending: {send: 'sending', stop: 'ending', ended: 'idle', timeout: 'idle'},
};

/** How long a stop may go unanswered before the composer frees itself and fetches the chat again (8.4). */
export const STOP_RELEASE_MS = 15_000;

export function nextPhase(phase: Phase, event: PhaseEvent): Phase {
  if (phase === 'disposed') return phase;
  const next = MOVES[phase][event];
  if (next) return next;
  // The stream may stop at any time; anything else with no move here is a fault in the caller.
  if (event === 'ended') return phase;
  throw new Error(t('The composer cannot take "{1}" while {2}.', event, phase));
}

/** The phase with the number of the latest send or stop, so an answer to an earlier one can be told apart. */
export type Sender = {phase: Phase; attempt: number};

export const IDLE: Sender = {phase: 'idle', attempt: 0};

/** A send or a stop begins; its answer must quote the returned attempt. */
export const begun = (sender: Sender, command: 'send' | 'stop'): Sender => ({phase: nextPhase(sender.phase, command), attempt: sender.attempt + 1});

/** The answer to attempt `attempt`. One that a later command superseded changes nothing, but the chat is fetched again so no old optimistic status sticks. */
export function answered(sender: Sender, attempt: number, result: 'sent' | 'stopped' | 'failed'): {sender: Sender; refetches: boolean} {
  if (attempt !== sender.attempt) return {sender, refetches: true};
  return {sender: {...sender, phase: nextPhase(sender.phase, result)}, refetches: result === 'failed'};
}

/** The stream stopped, or a stop went unanswered for STOP_RELEASE_MS. A stop given up on is a new attempt, so its late
 * answer is one a later command superseded and changes nothing. */
export const released = (sender: Sender, event: 'ended' | 'timeout'): Sender => ({phase: nextPhase(sender.phase, event), attempt: event === 'timeout' ? sender.attempt + 1 : sender.attempt});

/** While a stop is on its way the button is busy and pressing it again does nothing. */
export const isStopping = (sender: Sender): boolean => sender.phase === 'stopping' || sender.phase === 'ending';
