// Sharing a chat from its menu: `sessions.shareStatus`, `share` and `unshare` (the daemon's src/sync/share.ts). A share is a
// public page holding the conversation as it was when the link was made or last updated: what the person wrote and what
// Aux replied. What the agent did (each tool's input and output, screenshots) goes up only when the person chooses it here.
// A share is the account's: with none signed in on this Mac the dialog says so, with the way to sign in, and asks the
// service nothing.
import {Copy} from 'lucide-react';
import {useEffect, useState} from 'react';
import {formOf, SIGN_IN, type Account} from '../settings/pages/account.ts';
import {Dialog, Group, Row, Spinner, Switch} from '../settings/kit/Kit.tsx';
import {messageOf} from '../settings/toasts.ts';
import type {ChatRowEnv} from './env.ts';
import {t} from '../strings/t.ts';

/** `tools`: whether the link shows what the agent did, where the service says. */
type Link = {id: string; url: string; tools?: boolean};

export function ShareDialog({env, chatId, onClose}: {env: ChatRowEnv; chatId: string; onClose(): void}) {
  /** The chat's public link: `null` when it has none, `undefined` until that is known. */
  const [link, setLink] = useState<Link | null>();
  /** No account is signed in (`local`), or its sign-in was revoked (`paused`): there is nothing to share from. */
  const [signedOut, setSignedOut] = useState<'local' | 'paused'>();
  /** The link could not be read: the dialog says why and offers Retry, which counts here. */
  const [hasCheckFailed, setCheckFailed] = useState(false);
  const [checks, setChecks] = useState(0);
  const [withTools, setWithTools] = useState(false);
  const [isBusy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const input = {accountId: Number(env.accountId), sessionId: chatId};
  useEffect(() => {
    let isCurrent = true;
    setCheckFailed(false);
    setFailure(undefined);
    void (async () => {
      const form = formOf((await env.daemon.query('accounts.get', {accountId: input.accountId})) as Account);
      if (form !== 'signed-in') return isCurrent ? setSignedOut(form) : undefined;
      const found = (await env.daemon.query('sessions.shareStatus', input)) as Link | null;
      if (!isCurrent) return;
      setLink(found ?? null);
      // Update link republishes what the link already shows, unless the switch is then changed.
      setWithTools(found?.tools === true);
    })().catch(error => (isCurrent ? (setCheckFailed(true), setFailure(messageOf(error) || t('Could not check whether this chat is shared.'))) : undefined));
    return () => void (isCurrent = false);
  }, [chatId, checks]);
  const run = async (work: () => Promise<void>, fallback: string) => {
    setBusy(true);
    setFailure(undefined);
    await work().catch(error => setFailure(messageOf(error) || fallback));
    setBusy(false);
  };
  const publish = () => run(async () => setLink((await env.daemon.mutate('sessions.share', {...input, tools: withTools})) as Link), t('Could not share the chat.'));
  const stop = () => run(async () => (await env.daemon.mutate('sessions.unshare', input), setLink(null)), t('Could not stop sharing the chat.'));
  const copy = (url: string) => void env.copy(url).then(() => env.toaster.show({kind: 'success', title: t('Link copied')}), () => setFailure(t('Could not copy the link.')));
  return (
    <Dialog
      title={t('Share chat')}
      description={signedOut ? t('Sign in to Aux on this Mac to share chats.') : link ? t('Anyone with this link can read the chat as it was when the link was last updated.') : t('Makes a public link to this chat: what you wrote and what Aux replied. Anyone with the link can read it.')}
      isOpen
      width={480}
      canDismiss={!isBusy}
      onClose={onClose}
      error={failure}
      footer={
        <>
          {link ? (
            <button type="button" className="kit-button kit-button--outline settings-form__left" disabled={isBusy} onClick={() => void stop()}>
              {t('Stop sharing')}
            </button>
          ) : null}
          <button type="button" className="kit-button kit-button--secondary" disabled={isBusy} onClick={onClose}>
            {link ? t('Done') : t('Cancel')}
          </button>
          {signedOut ? (
            <button type="button" className="kit-button kit-button--default" onClick={() => (env.open(SIGN_IN), onClose())}>
              {signedOut === 'paused' ? t('Sign in again') : t('Sign in')}
            </button>
          ) : hasCheckFailed ? (
            <button type="button" className="kit-button kit-button--default" onClick={() => setChecks(checks + 1)}>
              {t('Retry')}
            </button>
          ) : (
            <button type="button" className="kit-button kit-button--default" disabled={isBusy || link === undefined} onClick={() => void publish()}>
              {isBusy ? <Spinner /> : null}
              {link ? t('Update link') : t('Create link')}
            </button>
          )}
        </>
      }
    >
      {link ? (
        <div className="settings-remote__box">
          <code className="settings-remote__command settings-remote__text" title={link.url}>
            {link.url}
          </code>
          <button type="button" className="kit-button kit-button--ghost kit-button--icon" aria-label={t('Copy link')} title={t('Copy link')} onClick={() => copy(link.url)}>
            <Copy size={16} strokeWidth={1.75} aria-hidden />
          </button>
        </div>
      ) : null}
      {signedOut || hasCheckFailed ? null : (
        <Group>
          <Row title={t('Include what the agent did')} description={withTools ? t('Tool steps and screenshots are shared too. They can show page text, file contents and command output.') : t('Tool steps and screenshots are left out.')}>
            <Switch label={t('Include what the agent did')} isOn={withTools} isDisabled={isBusy} onChange={setWithTools} />
          </Row>
        </Group>
      )}
    </Dialog>
  );
}
