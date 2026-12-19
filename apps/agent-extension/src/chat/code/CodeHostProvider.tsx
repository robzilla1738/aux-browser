import {useMemo, useState, type ReactNode} from 'react';
import {Confirm} from '../../settings/kit/Kit.tsx';
import type {Daemon} from '../../platform/daemon.ts';
import type {Chat} from '../session/store.ts';
import {codeApi} from './data.ts';
import {CodeHostContext, type CodeHost} from './parts.tsx';

type Question = {title: string; description: string; action: string; run(): Promise<unknown>};

export function CodeHostProvider({daemon, accountId, sessionId, chat, toast, openTab, openBeside, openDevPreview, pickFolder, openChat, children}: {daemon: Pick<Daemon, 'query' | 'mutate'> & Partial<Pick<Daemon, 'socketAddress'>>; accountId: number; sessionId: string; chat: Chat; children: ReactNode} & Pick<CodeHost, 'toast' | 'openTab' | 'openBeside' | 'openDevPreview' | 'pickFolder' | 'openChat'>) {
  const [question, setQuestion] = useState<Question>();
  const host = useMemo<CodeHost>(
    () => ({api: codeApi(daemon, accountId, sessionId), sessionId, chat, toast, openTab, openBeside, ...(openDevPreview ? {openDevPreview} : {}), ...(pickFolder ? {pickFolder} : {}), ...(openChat ? {openChat} : {}), confirm: (asked, run) => setQuestion({...asked, run})}),
    [daemon, accountId, sessionId, chat, toast, openTab, openBeside, openDevPreview, pickFolder, openChat],
  );
  return (
    <CodeHostContext value={host}>
      {children}
      <Confirm question={question} onAnswer={isConfirmed => (setQuestion(undefined), isConfirmed ? void question?.run() : undefined)} />
    </CodeHostContext>
  );
}
