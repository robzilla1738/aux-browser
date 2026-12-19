import {AsyncLocalStorage} from 'node:async_hooks';
import {sleep} from '../sleep.ts';

export const STEERED_WAIT = 'The wait ended early because a new instruction arrived. Follow it before continuing.';
type Scope = {steer: AbortSignal; stopStep: AbortController};
const repl = new AsyncLocalStorage<Scope>();

/** Only explicit REPL sleeps and wait APIs use this. Never wake a guest by making a timer look successful:
 * its next line may be an action on the page. Stop that step first and let normal host cleanup finish. */
export async function passiveDelay(ms: number, ended?: AbortSignal) {
  const scope = repl.getStore();
  if (!scope) return sleep(ms, ended);
  const {steer, stopStep} = scope;
  const stop = () => stopStep.abort(STEERED_WAIT);
  if (steer.aborted) stop();
  else steer.addEventListener('abort', stop, {once: true});
  try {
    await sleep(ms, ended ? AbortSignal.any([ended, stopStep.signal]) : stopStep.signal);
  } finally {
    steer.removeEventListener('abort', stop);
  }
}

function passive(name: string, description: string, input: unknown): boolean {
  if (name === 'subagent_wait') return true;
  if (name === 'wait') return description === '[aux-native-computer] wait';
  if (!input || typeof input !== 'object') return false;
  const args = input as Record<string, unknown>;
  if (name === 'bash_interact') return args.input === undefined && !args.resize && !args.signal;
  if (name !== 'browser_act' && name !== 'mac_act') return false;
  const steps = args.actions ?? [args];
  return Array.isArray(steps) && steps.length > 0 && steps.every(step => step && (step.type ?? step.action) === 'wait');
}

const interrupted = () => ({content: [{type: 'text' as const, text: STEERED_WAIT}], details: {interruptedBySteer: true}});

/** One tool invocation, including a wait beginning while input is already queued. The parent run, parallel
 * writes, and the child or process that is being observed all remain live. */
export async function withSteering<T>(tool: {name: string; description: string}, args: unknown,
  parent: AbortSignal | undefined, steer: AbortSignal, execute: (signal: AbortSignal | undefined) => Promise<T>) {
  const script = tool.name === 'repl';
  if (!script && !passive(tool.name, tool.description, args)) return execute(parent);
  if (steer.aborted && !script && !parent?.aborted) return interrupted();
  const stopStep = new AbortController();
  const wake = script ? stopStep.signal : steer;
  const signal = parent ? AbortSignal.any([parent, wake]) : wake;
  try {
    const result = await (script ? repl.run({steer, stopStep}, execute, signal) : execute(signal));
    // A terminal poll can have drained output. Preserve it even when the poll ended early.
    if (!wake.aborted || parent?.aborted || tool.name === 'bash_interact') return result;
  } catch (error) {
    if (!wake.aborted || parent?.aborted) throw error;
  }
  return interrupted();
}
