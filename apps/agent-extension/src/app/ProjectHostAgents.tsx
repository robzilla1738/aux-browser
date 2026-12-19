// SSH Projects: the coding agents a Project's chats run on its host. A CLI this Mac has that is
// missing there, or that no one has signed in to there, is said plainly on the Project's page with the one thing to do:
// its install or sign-in command, run in Aux's terminal on the host (a chat of the Project's own, whose terminal is an ssh
// session there), then Check again. A CLI that uses the person's own key there (Settings › Projects › SSH hosts) is ready.
import {PackagePlus, UserRound} from 'lucide-react';
import {useEffect, useState} from 'react';
import type {HostAgent} from '../chat/code/code.ts';
import {newChatAccessFields, NOT_CHOSEN, pageStorage} from '../chat/composer/access.ts';
import {setTerminalOpen} from '../chat/code/hooks.ts';
import {Spinner} from '../settings/kit/Kit.tsx';
import {plainMessage} from '../settings/toasts.ts';
import {t} from '../strings/t.ts';
import type {AppEnv} from './env.ts';

type Found = {host: {id: string; name: string}; agents: HostAgent[]};
const account = (env: AppEnv) => ({accountId: Number(env.accountId)});

export function ProjectHostAgents({env, projectId}: {env: AppEnv; projectId: string}) {
  const [found, setFound] = useState<Found>();
  const [isChecking, setChecking] = useState(false), [opening, setOpening] = useState<string>();
  const read = async (refresh = false) => await env.daemon.query('code.sshAgents', {...account(env), projectId, ...refresh ? {refresh} : {}}) as Found;
  useEffect(() => {
    let isLive = true;
    void read().then(next => isLive && setFound(next), () => {});
    return () => void (isLive = false);
  }, [projectId]);
  const needs = found?.agents.filter(agent => agent.state === 'missing' || agent.state === 'signed-out') ?? [];
  if (!found || !needs.length) return null;
  const host = found.host.name;
  const check = () => {
    setChecking(true);
    void read(true).then(setFound, error => env.toaster.show({kind: 'error', title: plainMessage(error, t('Couldn’t reach {1}.', host))})).finally(() => setChecking(false));
  };
  /** The command in a new chat of the Project, whose terminal runs it on the host and opens with the chat. */
  const runOnHost = async (agent: HostAgent, command: string) => {
    setOpening(agent.id);
    try {
      const title = agent.state === 'missing' ? t('Install {1} on {2}', agent.product, host) : t('Sign in to {1} on {2}', agent.product, host);
      const chat = await env.daemon.mutate('sessions.create', {...account(env), projectId, title, ...newChatAccessFields(NOT_CHOSEN, undefined, pageStorage())}) as {id: string};
      await env.daemon.mutate('code.terminalRun', {...account(env), sessionId: chat.id, command, cols: 100, rows: 30});
      setTerminalOpen(chat.id, true);
      env.openChat(chat.id);
    } catch (error) {
      env.toaster.show({kind: 'error', title: plainMessage(error, t('Couldn’t open a terminal on {1}.', host))});
    } finally {
      setOpening(undefined);
    }
  };
  return (
    <div className="app-host-agents" role="status" aria-label={t('Coding agents on {1}', host)}>
      {needs.map(agent => {
        const isMissing = agent.state === 'missing', Icon = isMissing ? PackagePlus : UserRound, action = agent.action;
        const command = action && 'command' in action ? action.command : undefined;
        return (
          <div key={agent.id} className="app-notice app-host-agent">
            <Icon className="app-host-agent__icon" size={16} strokeWidth={1.75} aria-hidden />
            <div className="app-host-agent__words">
              <p><strong>{isMissing ? t('{1} isn’t installed on {2}', agent.product, host) : t('{1} isn’t signed in on {2}', agent.product, host)}</strong></p>
              <p className="app-muted">{t('Chats in this Project run {1} on {2}, under its own sign-in there.', agent.product, host)}</p>
              {command ? <code className="app-host-agent__command" title={command}>{command}</code> : null}
            </div>
            <div className="app-host-agent__actions">
              {command ? (
                <button type="button" className="kit-button kit-button--secondary kit-button--sm" disabled={opening !== undefined} aria-busy={opening === agent.id} onClick={() => void runOnHost(agent, command)}>
                  {opening === agent.id ? <Spinner /> : null}
                  {isMissing ? t('Install on {1}', host) : t('Sign in on {1}', host)}
                </button>
              ) : action && 'url' in action ? (
                <button type="button" className="kit-button kit-button--secondary kit-button--sm" onClick={() => env.open(action.url)}>{t('How to install')}</button>
              ) : null}
              <button type="button" className="kit-button kit-button--ghost kit-button--sm" disabled={isChecking} onClick={check}>
                {isChecking ? t('Checking…') : t('Check again')}
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
