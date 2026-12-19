// SSH Projects: the Code card of a chat whose Project is on an SSH host. Its head names the host; until the card can
// read the repository there it shows how the host stands: connecting (the card's rows, waiting), or one row with why
// not in ssh's own words and the way to try again. A lost connection is a state, not an error, and isn't drawn red.
import {CircleAlert, PackagePlus, Server, Unplug, UserRound} from 'lucide-react';
import {useState} from 'react';
import {t} from '../../strings/t.ts';
import {codeError, type HostAgent, type SshHost} from './code.ts';
import {invalidateCode} from './data.ts';
import {CodeSpinner, useCodeHost} from './parts.tsx';
import './ssh-host.css';

/** The card head's mark of the host the chat works on. */
export function SshHostChip({host}: {host: SshHost}) {
  return (
    <span className="code-ssh-chip" title={t('{1} on {2}', host.path, host.name)}>
      <Server size={14} strokeWidth={1.75} aria-hidden />
      <span className="code-ssh-chip__name">{host.name}</span>
    </span>
  );
}

const TITLES: Record<Exclude<SshHost['state'], 'connecting' | 'connected'>, (name: string) => string> = {
  unreachable: name => t('Can’t reach {1}', name),
  auth: name => t('{1} didn’t accept the sign-in', name),
  hostKey: name => t('{1}’s host key isn’t trusted', name),
  folder: name => t('The folder isn’t on {1}', name),
  failed: name => t('Can’t connect to {1}', name),
  disconnected: name => t('Lost the connection to {1}', name),
};

/** The chat's coding agent when it can't run on the host yet: what's missing, the command that fixes it, and one button
 * that runs it in the chat's terminal there (Aux's own); a page to read when there is no command. The card's own status
 * reads the host again soon after, so the notice goes once the person has finished in the terminal. */
export function HostAgentNotice({agent}: {agent: HostAgent & {projectId: string; host: string}}) {
  const {chat, toast, openTab} = useCodeHost();
  const {action, host, product} = agent, isMissing = agent.state === 'missing';
  const command = action && 'command' in action ? action.command : undefined;
  const run = async () => {
    if (!command) return;
    const done = await chat.runInTerminal(command).catch(error => (toast('error', codeError(error)), 'kept' as const));
    if (done === 'none') toast('error', t('Open this chat’s terminal to run {1}.', command));
  };
  const Icon = isMissing ? PackagePlus : UserRound;
  return (
    <div className="code-ssh__problem code-ssh__agent" data-lost role="status">
      <Icon className="code-ssh__icon" size={16} strokeWidth={1.75} aria-hidden />
      <div className="code-ssh__words">
        <p className="code-ssh__title">{isMissing ? t('{1} isn’t installed on {2}', product, host) : t('{1} isn’t signed in on {2}', product, host)}</p>
        <p className="code-ssh__note">{t('This chat runs {1} on {2}, under its own sign-in there.', product, host)}</p>
        {command ? <code className="code-ssh__reason" title={command}>{command}</code> : null}
        <div className="code-ssh__actions">
          {command ? (
            <button type="button" className="kit-button kit-button--secondary kit-button--sm" onClick={() => void run()}>
              {isMissing ? t('Install on {1}', host) : t('Sign in on {1}', host)}
            </button>
          ) : action && 'url' in action ? (
            <button type="button" className="kit-button kit-button--secondary kit-button--sm" onClick={() => openTab(action.url)}>{t('How to install')}</button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/** The card body while the host can't be read: connecting rows, or the one row saying why with Retry. */
export function SshHostState({host}: {host: SshHost}) {
  const {api, sessionId, toast} = useCodeHost();
  const [isRetrying, setRetrying] = useState(false);
  if (host.state === 'connected') return null;
  if (host.state === 'connecting') {
    return (
      <div className="code-ssh" role="status" aria-busy="true" aria-label={t('Connecting to {1}…', host.name)}>
        <p className="code-ssh__caption">{t('Connecting to {1}…', host.name)}</p>
        {[62, 44, 54].map(width => (
          <div key={width} className="code-ssh__row" aria-hidden>
            <span className="kit-skeleton code-ssh__mark" />
            <span className="kit-skeleton code-ssh__bar" style={{width: `${width}%`}} />
          </div>
        ))}
      </div>
    );
  }
  const isLost = host.state === 'disconnected';
  const retry = () => {
    setRetrying(true);
    api.mutate('sshChatReconnect', {})
      .catch(error => toast('error', codeError(error)))
      .finally(() => (setRetrying(false), invalidateCode(sessionId, ['status'])));
  };
  return (
    <div className="code-ssh__problem" data-lost={isLost || undefined} role={isLost ? 'status' : 'alert'}>
      {isLost ? <Unplug className="code-ssh__icon" size={16} strokeWidth={1.75} aria-hidden /> : <CircleAlert className="code-ssh__icon" size={16} strokeWidth={1.75} aria-hidden />}
      <div className="code-ssh__words">
        <p className="code-ssh__title">{TITLES[host.state](host.name)}</p>
        {host.message ? <p className="code-ssh__reason" title={host.message}>{host.message}</p> : null}
      </div>
      <button type="button" className="kit-button kit-button--outline kit-button--sm code-ssh__retry" disabled={isRetrying} onClick={retry}>
        {isRetrying ? <CodeSpinner /> : null}
        <span>{isRetrying ? t('Connecting…') : isLost ? t('Reconnect') : t('Retry')}</span>
      </button>
    </div>
  );
}
