// Semantic exit codes for CLI thread orchestration (`aux thread start`, `aux thread send --wait`, `aux thread status`):
//   0   = completed cleanly
//   2   = paused / waiting for user input, approval, question, or secret
//   1   = error / aborted / failed
//   124 = timed out waiting (--wait)

export const THREAD_EXIT_COMPLETED = 0;
export const THREAD_EXIT_ERROR = 1;
export const THREAD_EXIT_NEEDS_INPUT = 2;
export const THREAD_EXIT_TIMEOUT = 124;

export type ThreadSemanticExitCode = 0 | 1 | 2 | 124;

export interface ThreadOutcome {
  sessionId: string;
  status: string;
  exitCode: ThreadSemanticExitCode;
  needsInput: boolean;
  suspension?: {kind?: string; toolCallId?: string; message?: string} | null;
  finalReply?: string;
  error?: string;
}

export function classifyThreadExitCode(status: string | undefined, suspension?: unknown): {exitCode: ThreadSemanticExitCode; needsInput: boolean} {
  if (status === 'suspended' || (suspension !== null && suspension !== undefined)) {
    return {exitCode: THREAD_EXIT_NEEDS_INPUT, needsInput: true};
  }
  if (status === 'errored' || status === 'aborted' || status === 'interrupted') {
    return {exitCode: THREAD_EXIT_ERROR, needsInput: false};
  }
  return {exitCode: THREAD_EXIT_COMPLETED, needsInput: false};
}

export interface WaitForThreadSettlementOptions {
  accountId: number;
  sessionId: string;
  timeoutMs: number;
  getStatus: () => string | undefined;
  isRunning: () => boolean;
  waitForIdle?: () => Promise<void>;
  onSessionUpdated: (listener: (event: {data?: {accountId?: number; sessionId?: string}}) => void) => () => void;
}

/** Waits until a thread suspends for user input OR finishes running and leaves `running`/`queued`.
 * Requires `!isRunning()` before accepting `'idle'` so `--wait` never returns prematurely right after `server.begin()`. */
export async function waitForThreadSettlement(options: WaitForThreadSettlementOptions): Promise<boolean> {
  const {accountId, sessionId, timeoutMs, getStatus, isRunning, waitForIdle, onSessionUpdated} = options;
  const isSettled = () => {
    const status = getStatus();
    if (status === undefined) return true;
    if (status === 'suspended') return true;
    if (isRunning()) return false;
    return status !== 'running' && status !== 'queued';
  };
  if (isSettled()) return false;
  return await new Promise<boolean>(resolve => {
    let done = false;
    const finish = (timedOut: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      unsub();
      resolve(timedOut);
    };
    const check = () => {
      if (isSettled()) finish(false);
    };
    const unsub = onSessionUpdated(({data}) => {
      if (data?.accountId === accountId && data?.sessionId === sessionId) check();
    });
    if (waitForIdle) {
      void waitForIdle().then(check, check);
    }
    const timer = setTimeout(() => finish(true), timeoutMs);
    timer.unref?.();
    check();
  });
}
