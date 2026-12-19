import {AudioBrainPage} from '../../audio-brain/AudioBrainPage.tsx';
import {auxAddress} from '../../platform/pages.ts';
import type {Env} from '../env.ts';

export function Recordings({env}: {env: Env}) {
  return <AudioBrainPage sessionId={env.query.get('session') ?? undefined} env={{
    accountId: env.accountId,
    daemon: env.daemon,
    toaster: env.toaster,
    open: env.open,
    href: auxAddress,
    openChat: id => env.open(auxAddress(`/u/${env.accountId}/tasks/${encodeURIComponent(id)}`)),
    selectRecording: session => env.navigate('recordings', session ? {session} : undefined, 'replace'),
  }} />;
}
