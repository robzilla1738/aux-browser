/* See THIRD_PARTY.md for applicable source credits. */
import {lazy, Suspense, useEffect, useLayoutEffect} from 'react';
import {codeError, dispatchCodeCard} from './code.ts';
import {fetchFresh} from './data.ts';
import {attachToChat, useCodeHost, type CodeHost} from './parts.tsx';

const QuickOpenDialog = lazy(() => import('./QuickOpen.tsx').then(module => ({default: module.QuickOpenDialog})));

const FOLLOW_MS = 120_000;
type RunResult = {done: boolean; output: string; exitCode?: number | null};

/** Waits for a shell-mode command (up to two minutes), then adds the command, what it printed and how it ended to the draft. */
async function follow(host: CodeHost, id: string, command: string): Promise<void> {
  let result: RunResult | null = null;
  for (const until = Date.now() + FOLLOW_MS; Date.now() < until; ) {
    result = await fetchFresh<RunResult>(host.api, 'terminalRunResult', {id, wait: 10_000}).catch(() => null);
    if (!result || result.done) break;
  }
  if (!result) return;
  const end = !result.done ? '\n(still running)' : result.exitCode === null || result.exitCode === undefined ? '' : `\n(exit status ${result.exitCode})`;
  const name = `${`$ ${command}`.replace(/[/\\:]/g, '-').slice(0, 56)}.txt`;
  await attachToChat(host.chat, [new File([`$ ${command}\n${result.output}${end}\n`], name, {type: 'text/plain'})]);
}

export function CodeChatTools({onOpenFile, onOpenTerminal}: {onOpenFile(path: string): void; onOpenTerminal(): void}) {
  const host = useCodeHost();
  const {sessionId} = host;
  useEffect(() => {
    const find = (event: KeyboardEvent) => {
      if (!event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'p') return;
      event.preventDefault();
      dispatchCodeCard(sessionId, {type: 'finder', open: true});
    };
    window.addEventListener('keydown', find);
    return () => window.removeEventListener('keydown', find);
  }, [sessionId]);
  // A host sign-in action can be visible as soon as the card mounts. Register
  // its terminal before paint, independently of the file finder's lazy chunk.
  useLayoutEffect(() => {
    // `attaches`: a `!` message's output goes to the chat when it ends; a button's own command (runInTerminal) stays in the terminal.
    host.chat.offerShell(async (command, {attaches = true} = {}) => {
      onOpenTerminal();
      const started = await host.api.mutate<{id: string}>('terminalRun', {command, cols: 100, rows: 30}).catch(error => (host.toast('error', codeError(error)), null));
      if (!started) return 'kept';
      if (attaches) void follow(host, started.id, command);
      return 'run';
    });
    return () => host.chat.offerShell(undefined);
  }, [host, onOpenTerminal]);
  return <Suspense fallback={null}><QuickOpenDialog onOpenFile={onOpenFile} /></Suspense>;
}
