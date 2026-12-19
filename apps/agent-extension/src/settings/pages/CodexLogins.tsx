import {useEffect, useState} from 'react';
import type {Env} from '../env.ts';
import {Confirm, Group, Row, Section, Select, Spinner} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';
import {t} from '../../strings/t.ts';

/** `authOverlay` shares the main Codex home (sessions, skills, config) and keeps only its own login; `isolated` has a home of its own. */
type Mode = 'authOverlay' | 'isolated';
type Login = {id: string; name: string; state: string; login?: string; mode?: Mode; home?: string; sharedHome?: string; account?: string; inUse?: boolean};
type Logins = {logins: Login[]; defaultInUse?: boolean; activeProviderId?: string; rolloverEnabled?: boolean};

const modes = () => [
  {value: 'authOverlay' as const, label: t('Shared home')},
  {value: 'isolated' as const, label: t('Isolated home')},
];

function status(login: Login) {
  switch (login.state) {
    case 'ready': return t('Ready to choose in chats');
    case 'signed-out': return t('Run the sign-in command in Terminal, then check again.');
    case 'not-installed': return t('Install Codex CLI to use this connection.');
    case 'unavailable': return t('The connection folder is unavailable.');
    case 'error': return t('Aux couldn’t check this login.');
    default: return t('Check this connection after signing in.');
  }
}

export function CodexLogins({env, onChanged}: {env: Env; onChanged(): void}) {
  const [logins, setLogins] = useState<Login[]>();
  const [name, setName] = useState('');
  const [home, setHome] = useState<string>();
  const [mode, setMode] = useState<Mode>('authOverlay');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [removing, setRemoving] = useState<Login>();
  const account = async () => ({accountId: (await env.daemon.binding()).accountId});
  const load = async (refresh = false) => {
    const result = await env.daemon.query('models.providerCliCodexLogins', {...await account(), refresh}) as Logins;
    setLogins(result.logins);
  };
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try { await work(); }
    catch (problem) { setError(messageOf(problem) || t('Something went wrong')); }
    finally { setBusy(false); }
  };
  useEffect(() => { void run(load); }, []);
  const copy = (command: string) => void env.copy(command).then(
    () => env.toaster.show({kind: 'success', title: t('Copied')}),
    problem => setError(messageOf(problem) || t('Could not copy')),
  );
  return (
    <Section title={t('Codex connections')}>
      <Group>
        <Row title={t('Named connections')} description={t('Choose a connection in the chat model menu. Share your main Codex home for sessions and skills, or keep a connection isolated.')}>
          <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={busy} onClick={() => void run(async () => { await load(true); onChanged(); })}>
            {busy ? <Spinner /> : null}{t('Check again')}
          </button>
        </Row>
        {(logins ?? []).map(login => (
          <div key={login.id}>
            <Row title={login.name} description={[login.inUse ? t('Active') : '', status(login), login.account].filter(Boolean).join(' · ')}>
              <Select
                label={t('Codex home for {1}', login.name)}
                isSmall
                isDisabled={busy}
                value={login.mode ?? 'authOverlay'}
                options={modes()}
                onChange={next => void run(async () => {
                  await env.daemon.mutate('models.providerCliSetCodexLoginMode', {...await account(), id: login.id, mode: next});
                  await load();
                  onChanged();
                })}
              />
              <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={busy} onClick={() => setRemoving(login)}>{t('Remove')}</button>
            </Row>
            {login.login && ['unchecked', 'signed-out', 'error'].includes(login.state) ? (
              <div className="settings-row settings-row--column">
                <code className="settings-code-line">{login.login}</code>
                <span className="settings-row--end settings-buttons">
                  <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => copy(login.login!)}>{t('Copy')}</button>
                  <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => void run(async () => { await env.daemon.mutate('models.providerCliOpenTerminal', await account()); })}>{t('Open Terminal')}</button>
                </span>
              </div>
            ) : null}
          </div>
        ))}
        {env.bridge && mode === 'isolated' ? (
          <Row title={t('Use an existing Codex home')} description={home ?? t('Choose the folder used by your existing Codex login.')}>
            <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={busy} onClick={() => void run(async () => {
              const picked = await env.bridge!('Aux.pickDirectory', {prompt: t('Choose an existing Codex home')}) as {path?: string};
              if (picked.path) setHome(picked.path);
            })}>{t('Choose folder')}</button>
            {home ? <button type="button" className="kit-button kit-button--ghost kit-button--sm" disabled={busy} onClick={() => setHome(undefined)}>{t('Clear')}</button> : null}
          </Row>
        ) : null}
        <form onSubmit={event => {
          event.preventDefault();
          if (!name.trim() || busy) return;
          void run(async () => {
            await env.daemon.mutate('models.providerCliAddCodexLogin', {...await account(), name: name.trim(), mode, ...(mode === 'isolated' && home ? {home} : {})});
            setName('');
            setHome(undefined);
            setMode('authOverlay');
            await load();
            onChanged();
          });
        }}>
          <Row title={t('Add a Codex connection')} isStacked description={mode === 'authOverlay' ? t('Shares your main Codex home and keeps only its own login. Name it, then sign in using Terminal.') : t('Uses its own Codex home and sessions. Name it, then sign in using Terminal.')}>
            <div className="settings-buttons settings-codex-add">
              <input className="kit-input" aria-label={t('Connection name')} value={name} maxLength={64} onChange={event => setName(event.currentTarget.value)} />
              <Select label={t('Codex home')} isSmall isDisabled={busy} value={mode} options={modes()} onChange={setMode} />
              <button type="submit" className="kit-button kit-button--outline kit-button--sm" disabled={busy || !name.trim()}>{t('Add')}</button>
            </div>
          </Row>
        </form>
        {error ? <p className="settings-errors" role="alert">{error}</p> : null}
      </Group>
      <Confirm question={removing ? {
        title: t('Remove Codex connection?'),
        description: t('Aux will stop offering this connection. Its Codex login and history stay on this Mac.'),
        action: t('Remove'),
      } : undefined} onAnswer={confirmed => {
        const id = removing?.id;
        setRemoving(undefined);
        if (confirmed && id) void run(async () => {
          await env.daemon.mutate('models.providerCliRemoveCodexLogin', {...await account(), id});
          await load();
          onChanged();
        });
      }} />
    </Section>
  );
}
