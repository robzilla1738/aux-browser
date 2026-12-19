import {AppWindow, Hash, SquareChevronRight, SquareTerminal, type LucideIcon} from 'lucide-react';
import {useEffect, useRef} from 'react';
import type {Daemon} from '../platform/daemon.ts';
import type {MenuAction} from '../settings/kit/Kit.tsx';
import {plainMessage, type Toaster} from '../settings/toasts.ts';
import {t} from '../strings/t.ts';
import {continueInTerminal, nativeSessions, TERMINAL_EVENT, toolName, toolOfProvider} from './native-sessions.ts';

type HandBackEnv = {daemon: Daemon; accountId: string | number; toaster: Toaster; copy(text: string): Promise<void>};

const icon = (Icon: LucideIcon) => <Icon size={16} strokeWidth={1.75} aria-hidden />;

/** The chat menu's ways back to the chat's own tool; none for a chat that runs on no coding tool's CLI. Continue in Terminal
 * needs the chat's own page, where its Terminal tab is. The menu puts them in a group of their own (`hasDividerBefore` on the
 * first). */
export function handBackActions(env: HandBackEnv, chat: {id: string; model?: {provider: string} | undefined}, hasTerminal: boolean): MenuAction[] {
  const tool = chat.model ? toolOfProvider(chat.model.provider) : undefined;
  if (!tool) return [];
  const api = nativeSessions(env.daemon, Number(env.accountId));
  const failed = (title: string) => (failure: unknown) => env.toaster.show({kind: 'error', title, description: plainMessage(failure, '')});
  const copy = (read: () => Promise<string>, done: string) => () =>
    void read().then(text => env.copy(text)).then(() => env.toaster.show({kind: 'success', title: done}), failed(t('Could not copy')));
  const name = toolName(tool);
  return [
    ...(hasTerminal ? [{key: 'continue-in-terminal', label: t('Continue in Terminal'), icon: icon(SquareTerminal), shortcutKey: 't', onPress: () => void continueInTerminal(chat.id)}] : []),
    {key: 'open-in-tool', label: t('Open in {1}', name), icon: icon(AppWindow), shortcutKey: 'o',
      onPress: () => void api.handBack(chat.id, 'app').then(() => env.toaster.show({kind: 'success', title: t('Opened in {1}', name)}), failed(t('Couldn’t open the session in {1}', name)))},
    {key: 'copy-resume-command', label: t('Copy resume command'), icon: icon(SquareChevronRight), onPress: copy(async () => (await api.resumeCommand(chat.id)).command, t('Resume command copied'))},
    // The tool's own id for the session, named so it never reads as the chat's (Copy chat ID).
    {key: 'copy-session-id', label: t('Copy {1} session ID', name), icon: icon(Hash), onPress: copy(async () => (await api.resumeCommand(chat.id)).nativeId, t('Session ID copied'))},
  ].map((action, index) => (index ? action : {...action, hasDividerBefore: true}));
}

/** Continue in Terminal for the chat on this page, asked for by its menu, by `/terminal` or by another surface
 * (`aux:continue-in-terminal` with `{chatId}`): Aux lets the session go, then types the tool's resume command into the
 * chat's Terminal tab and shows it. */
export function useContinueInTerminal(env: HandBackEnv, chatId: string | undefined, showTerminal: () => void) {
  const current = useRef({env, chatId, showTerminal});
  current.current = {env, chatId, showTerminal};
  useEffect(() => {
    const run = async (event: Event) => {
      const {env, chatId, showTerminal} = current.current;
      if (!chatId || (event as CustomEvent<{chatId?: string}>).detail?.chatId !== chatId) return;
      const accountId = Number(env.accountId);
      try {
        const {command} = await nativeSessions(env.daemon, accountId).handBack(chatId, 'none');
        showTerminal();
        await env.daemon.mutate('code.terminalRun', {accountId, sessionId: chatId, command, cols: 100, rows: 30});
      } catch (failure) {
        env.toaster.show({kind: 'error', title: t('Couldn’t continue in Terminal'), description: plainMessage(failure, '')});
      }
    };
    window.addEventListener(TERMINAL_EVENT, run);
    return () => window.removeEventListener(TERMINAL_EVENT, run);
  }, []);
}
