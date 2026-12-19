import {useLayoutEffect, useMemo} from 'react';
import {TerminalPanel, type TerminalHost} from '../chat/code/Terminal.tsx';
import {codeApi} from '../chat/code/data.ts';
import {CodeHostContext} from '../chat/code/parts.tsx';
import {t} from '../strings/t.ts';
import type {AppEnv} from './env.ts';

/** The same terminal as the Code drawer, independent of the lifetime of any chat. */
export function TerminalPage({env, sessionId}: {env: AppEnv; sessionId: string}) {
  useLayoutEffect(() => {
    document.title = t('Terminal');
  }, []);
  const host = useMemo<TerminalHost>(() => ({
    api: codeApi(env.daemon, Number(env.accountId), sessionId),
    sessionId,
    toast: (kind, title) => env.toaster.show({kind, title}),
  }), [env, sessionId]);
  return <CodeHostContext value={host}>
    <TerminalPanel label={t('Terminal')} folder={undefined} />
  </CodeHostContext>;
}
