import {Fragment, useEffect, useState} from 'react';
import type {Env} from '../env.ts';
import {Group, Row, Section, Spinner} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';
import {t} from '../../strings/t.ts';

type Login = {id: string; state: 'ready' | 'signed-out' | 'error' | 'not-installed'; inUse: boolean; email?: string; plan?: string; detail?: string; signIn?: string};
type Logins = {logins: Login[]};
const accountOf = async (env: Env) => ({accountId: (await env.daemon.binding()).accountId});

export function ClaudeLogins({env}: {env: Env}) {
  const {daemon, toaster} = env;
  const [found, setFound] = useState<Logins>();
  const [error, setError] = useState('');
  const [isBusy, setBusy] = useState(false);
  const read = (refresh = false) => accountOf(env).then(input => daemon.query('models.providerCliClaudeLogins', {...input, ...(refresh ? {refresh} : {})})).then(next => setFound(next as Logins));
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try {
      await work();
    } catch (problem) {
      setError(messageOf(problem) || t('Something went wrong'));
    } finally {
      setBusy(false);
    }
  };
  // The first read fails as a later one does: the line says why, and Check again asks again.
  useEffect(() => void run(read), []);
  const copy = (command: string) => void env.copy(command).then(() => toaster.show({kind: 'success', title: t('Copied')}), problem => toaster.show({kind: 'error', title: messageOf(problem) || t('Could not copy')}));
  const add = () => run(async () => setFound(await daemon.mutate('models.providerCliAddClaudeLogin', await accountOf(env)) as Logins));
  const remove = (id: string) => run(async () => setFound(await daemon.mutate('models.providerCliRemoveClaudeLogin', {...(await accountOf(env)), id}) as Logins));
  const describe = (login: Login) => [login.plan ? login.plan[0]!.toUpperCase() + login.plan.slice(1) : '', login.inUse ? t('New chats use this login') : '',
    login.state === 'signed-out' ? t('Not signed in. Run this in Terminal, then check again.') : login.state === 'error' ? login.detail ?? t('Aux couldn’t check this login.') : login.state === 'not-installed' ? t('Claude Code isn’t installed.') : '']
    .filter(Boolean).join(' · ');
  return (
    <Section title={t('Claude Code logins')}>
      <Group>
        <Row title={t('More than one login')} description={t('When a plan’s usage limit stops a chat, Aux moves the chat to your next login and says so.')}>
          <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={isBusy} onClick={() => void run(() => read(true))}>
            {isBusy ? <Spinner /> : null}{t('Check again')}
          </button>
        </Row>
        {(found?.logins ?? []).map(login => (
          <Fragment key={login.id}>
            <Row title={login.email ?? (login.id === 'default' ? t('Your Claude Code login') : t('Another Claude Code login'))} description={describe(login)}>
              {login.id === 'default' ? null : (
                <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={isBusy} onClick={() => void remove(login.id)}>{t('Remove')}</button>
              )}
            </Row>
            {login.signIn ? (
              <div className="settings-row settings-row--column">
                <code className="settings-code-line">{login.signIn}</code>
                <span className="settings-row--end settings-buttons">
                  <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => copy(login.signIn!)}>{t('Copy')}</button>
                  <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => void accountOf(env).then(input => daemon.mutate('models.providerCliOpenTerminal', input)).catch(problem => setError(messageOf(problem)))}>{t('Open Terminal')}</button>
                </span>
              </div>
            ) : null}
          </Fragment>
        ))}
        <Row title={t('Add a login…')} description={t('Another Claude Code sign-in, kept in a folder Aux makes for it. Your own login in ~/.claude stays as it is.')}>
          <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={isBusy} onClick={() => void add()}>{t('Add')}</button>
        </Row>
        {error ? <p className="settings-errors" role="alert">{error}</p> : null}
      </Group>
    </Section>
  );
}
