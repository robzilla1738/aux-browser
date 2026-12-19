// A page over a daemon that may not be up yet, may restart, or may refuse this account. No answer yet (platform/daemon.ts,
// `isUnreachable`: away, starting or stopping) is waited out by asking again; an answer, whatever it says, is shown with
// what the person can do and a Retry.
import {isNotReady, isUnreachable} from '../../platform/daemon.ts';
import {plainMessage} from '../../settings/toasts.ts';
import {t} from '../../strings/t.ts';

export const RETRY_MS = 2_000;

/** Asks until the daemon answers: again every 2 s while it is unreachable, telling `onWaiting` before each wait. Any
 * other failure is thrown, for the page to show. */
export async function whenReachable<Answer>(ask: () => Promise<Answer>, later: (run: () => void, ms: number) => void, onWaiting: () => void = () => {}): Promise<Answer> {
  for (;;) {
    try {
      return await ask();
    } catch (failure) {
      if (!isUnreachable(failure)) throw failure;
      onWaiting();
      await new Promise<void>(resolve => later(resolve, RETRY_MS));
    }
  }
}

/** A failure in words a person can act on: the daemon's own sentence where it reads as one, never a code's internals,
 * else `fallback`. A daemon that is starting is said as the panel says it. */
export const failureText = (failure: unknown, fallback = t('Please try again.')): string =>
  isNotReady(failure) ? t('Getting your agent ready…') : isUnreachable(failure) ? t('Background service is not responding. Restart Aux.') : plainMessage(failure, fallback);
