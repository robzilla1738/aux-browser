import {messageOf, type Toast} from './toasts.ts';
import {t} from '../strings/t.ts';

/** `unknown`: this Aux can't tell, as on a build whose Computer Use has no helper that reads Messages. */
export type DiskAccess = 'granted' | 'not_detected' | 'unknown';
export const diskAccessOf = (reply: unknown): DiskAccess => {
  const status = (reply as {status?: unknown} | null)?.status;
  return status === 'granted' || status === 'not_detected' ? status : 'unknown';
};

type Said = Pick<Toast, 'kind' | 'title'>;
/** The set-up: the system is asked, then access is read again; what it came to, and what to say. */
export async function setUpDiskAccess(request: () => Promise<unknown>, check: () => Promise<DiskAccess>): Promise<{status: DiskAccess | undefined; said: Said}> {
  try {
    if ((await request() as {completed?: unknown} | null)?.completed === false) return {status: undefined, said: {kind: 'warning', title: t('Permission setup cancelled.')}};
    const status = await check();
    return status === 'granted'
      ? {status, said: {kind: 'success', title: t('Messages access is set up.')}}
      : {status, said: {kind: 'error', title: t('Grant Aux Computer Use permission in System Settings before trying again.')}};
  } catch (error) {
    return {status: undefined, said: {kind: 'error', title: messageOf(error) || t('Permission setup failed.')}};
  }
}
