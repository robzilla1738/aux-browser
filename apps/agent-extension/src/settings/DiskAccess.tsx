import {Check} from 'lucide-react';
import {useEffect, useState} from 'react';
import type {Daemon} from '../platform/daemon.ts';
import {Spinner} from './kit/Kit.tsx';
import type {Toast} from './toasts.ts';
import {t} from '../strings/t.ts';
import {diskAccessOf, setUpDiskAccess, type DiskAccess} from './full-disk-access.ts';

type Host = {daemon: Daemon; isMac: boolean; toaster: {show(toast: Omit<Toast, 'id'>): unknown}};

/** Access as last read (undefined until it is, and off a Mac), and the set-up, which answers whether access is now held. */
export function useDiskAccess(host: Host): {status: DiskAccess | undefined; isSettingUp: boolean; setUp(): Promise<boolean>} {
  const [status, setStatus] = useState<DiskAccess>();
  const [isSettingUp, setSettingUp] = useState(false);
  const account = async () => ({accountId: (await host.daemon.binding()).accountId});
  const check = async () => {
    const read = await host.daemon.query('fullDiskAccess.check', await account()).then(diskAccessOf, () => 'unknown' as const);
    setStatus(read);
    return read;
  };
  useEffect(() => {
    if (!host.isMac) return;
    void check();
    const onFocus = () => void check();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);
  const setUp = async () => {
    setSettingUp(true);
    const {status: after, said} = await setUpDiskAccess(async () => host.daemon.mutate('fullDiskAccess.request', await account()), check);
    setSettingUp(false);
    host.toaster.show(said);
    return after === 'granted';
  };
  return {status, isSettingUp, setUp};
}

/** The outline button: Enabled with a check once granted, Not available yet while this Aux can't tell, else `label`. */
export function DiskAccessButton({access, label}: {access: ReturnType<typeof useDiskAccess>; label: string}) {
  const {status, isSettingUp} = access;
  return (
    <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={status !== 'not_detected' || isSettingUp} onClick={() => void access.setUp()}>
      {status === 'granted' ? (
        <>
          <Check size={14} strokeWidth={1.75} aria-hidden />
          {t('Enabled')}
        </>
      ) : status === 'unknown' ? (
        t('Not available yet')
      ) : (
        <>
          {isSettingUp ? <Spinner /> : null}
          {label}
        </>
      )}
    </button>
  );
}
