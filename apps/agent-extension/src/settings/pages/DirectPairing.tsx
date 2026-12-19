import {Copy, Plus, Trash2} from 'lucide-react';
import {useEffect, useState} from 'react';
import {QRCodeSVG} from 'qrcode.react';
import {usePolled, type Env} from '../env.ts';
import {Confirm, Dialog, Spinner} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';
import {t} from '../../strings/t.ts';
import {PendingSignIns} from './Account.tsx';
import {withCode} from './code-text.tsx';
import type {RemoteStatus} from './developers.ts';

/** `local`: paired with this Mac alone, with no Aux account; it reaches the Mac on its network only. */
export type PairedDevice = {id: string; name: string; pairedAt: string; local?: true};
type Invitation = {url: string; expiresAt: number};
/** What waits for an answer here: a device that proved the invitation (`route`: how it reached this Mac); a phone that
 * scanned it and asks to sign in to the account before it pairs (`signIn`, with its request); or the invitation's refusal
 * after more than one device signed in with it (`conflict`). */
type Asking = {deviceId: string; name: string; route: 'network' | 'relay'; local?: true} | {requestId: string; deviceId: string; name: string; route: 'account'; signIn: true};
type Pending = Asking | {route: 'account'; conflict: true} | null;

/** Pairing, under the Remote Control switch while it is on: the devices this Mac admitted, each with its removal, and the
 * invitation a new one pairs from. A device is approved here, on the Mac, before it is kept; the question says whether it
 * came over this Mac's network or through the relay, since one from elsewhere deserves a second look. A phone that isn't
 * signed in is asked about once: that Allow signs it in and admits its pairing, and the dialog waits until it is paired. */
export function DirectPairing({env, direct, devices, refreshDevices, onDeviceRemoved}: {env: Env; direct: NonNullable<RemoteStatus['direct']>; devices: PairedDevice[]; refreshDevices(): Promise<void>; onDeviceRemoved(id: string): void}) {
  const {daemon, toaster} = env;
  const account = async () => ({accountId: (await daemon.binding()).accountId});
  const [invitation, setInvitation] = useState<Invitation>();
  const [working, setWorking] = useState(false);
  const [failure, setFailure] = useState('');
  const [revokeId, setRevokeId] = useState<string>();
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    if (!invitation) return;
    const update = () => setExpired(Date.now() >= invitation.expiresAt);
    update();
    const timer = setTimeout(update, Math.max(0, invitation.expiresAt - Date.now()));
    window.addEventListener('focus', update);
    document.addEventListener('visibilitychange', update);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('focus', update);
      document.removeEventListener('visibilitychange', update);
    };
  }, [invitation]);
  const [pairing, refreshPending] = usePolled(async () => ({
    url: invitation?.url,
    request: (await daemon.query('remoteControl.pendingPairing', await account())) as Pending,
  }), () => 1_000, !invitation || expired);
  const pending = invitation && !expired && pairing?.url === invitation.url ? pairing.request : null;
  /** The phone allowed to sign in, from when: it is paired once the list has it paired since. */
  const [connecting, setConnecting] = useState<{deviceId: string; name: string; since: number}>();
  const [listed] = usePolled<PairedDevice[]>(async () => (await daemon.query('remoteControl.pairedDevices', await account())) as PairedDevice[], () => 1_000, !connecting || expired);
  const arrived = !!connecting && !!listed?.some(device => device.id === connecting.deviceId && Date.parse(device.pairedAt) >= connecting.since);
  const conflict = !!pending && 'conflict' in pending;
  const canUseInvitation = !!invitation && !expired && !conflict;
  const asking = pending && !('conflict' in pending) && !('signIn' in pending && pending.deviceId === connecting?.deviceId) ? pending : null;

  const open = async () => {
    setFailure('');
    setWorking(true);
    try {
      const next = (await daemon.mutate('remoteControl.pairingInvitation', await account())) as Invitation;
      setInvitation(next);
      setExpired(false);
      setConnecting(undefined);
      refreshPending();
    } catch (error) {
      toaster.show({kind: 'error', title: t('Could not start pairing'), description: messageOf(error)});
    } finally { setWorking(false); }
  };
  // Working while it is on its way, so the dialog can't be dismissed again meanwhile.
  const close = async () => {
    setWorking(true);
    try {
      await daemon.mutate('remoteControl.closePairingInvitation', await account());
      setInvitation(undefined);
      setConnecting(undefined);
    } catch (error) {
      setFailure(messageOf(error) || t('Could not close pairing'));
      return;
    } finally { setWorking(false); }
    void refreshDevices();
  };
  useEffect(() => {
    if (!arrived) return;
    toaster.show({kind: 'success', title: t('Phone paired')});
    void close();
  }, [arrived]);
  const answer = async (allow: boolean) => {
    if (!asking) return;
    setFailure('');
    setWorking(true);
    const since = Date.now();
    try {
      const result = (await daemon.mutate('remoteControl.respondPairing', {...(await account()), deviceId: asking.deviceId, ...('requestId' in asking ? {requestId: asking.requestId} : {}), allow})) as {answered?: boolean; signIn?: boolean};
      if (!result.answered) throw new Error(t('This pairing request has expired.'));
      if (allow && result.signIn) return setConnecting({deviceId: asking.deviceId, name: asking.name, since});
      toaster.show({kind: allow ? 'success' : 'warning', title: allow ? t('Phone approved') : t('Phone declined')});
      await close();
    } catch (error) {
      setFailure(messageOf(error) || t('Could not answer pairing request'));
    } finally { setWorking(false); }
  };
  const revoke = async (id: string) => {
    try {
      await daemon.mutate('remoteControl.revokeDevice', {...(await account()), deviceId: id});
      onDeviceRemoved(id);
      void refreshDevices();
      toaster.show({kind: 'success', title: t('Phone removed')});
    } catch (error) {
      toaster.show({kind: 'error', title: t('Could not remove phone'), description: messageOf(error)});
    }
  };

  return (
    <>
      <div className="settings-remote__box">
        <div className="settings-remote__text"><p>{direct.error ?? (direct.listening ? t('Private connection ready') : t('Starting private connection…'))}</p></div>
        <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={!direct.listening || working} onClick={() => void open()}>
          {working ? <Spinner /> : <Plus size={15} strokeWidth={1.75} aria-hidden />}{t('Pair phone')}
        </button>
      </div>
      {devices.map(device => (
        <div key={device.id} className="settings-remote__box">
          <div className="settings-remote__text"><p>{device.name}</p><p>{device.local ? t('Paired {1} · this Mac only', new Date(device.pairedAt).toLocaleDateString()) : t('Paired {1}', new Date(device.pairedAt).toLocaleDateString())}</p></div>
          <button type="button" className="kit-button kit-button--ghost kit-button--icon" aria-label={t('Remove {1}', device.name)} onClick={() => setRevokeId(device.id)}>
            <Trash2 size={16} strokeWidth={1.75} aria-hidden />
          </button>
        </div>
      ))}
      <Dialog title={t('Pair a phone')} description={direct.enrolled ? t('Open this pairing link on your phone. It connects directly on the same network, or through Aux’s relay from another one. It expires after 10 minutes.')
        : t('Open this pairing link on your phone or another computer on the same network. It pairs with this Mac only, with no Aux account. It expires after 10 minutes.')} isOpen={!!invitation} canDismiss={!working} onClose={close} width={512} error={failure}
        footer={<>
          <button type="button" className="kit-button kit-button--secondary" disabled={working} onClick={() => void close()}>{t('Done')}</button>
          {expired || conflict ? <button type="button" className="kit-button kit-button--default" disabled={working} onClick={() => void open()}>
            {working ? <Spinner /> : null}{t('Generate new code')}
          </button> : null}
        </>}>
        {canUseInvitation ? <div className="settings-pairing-qr"><QRCodeSVG value={invitation!.url} size={220} level="M" title={t('Pairing code')} /></div> : null}
        {canUseInvitation ? <div className="settings-remote__box"><code className="settings-remote__command" title={invitation!.url}>{invitation!.url}</code>
          <button type="button" className="kit-button kit-button--ghost kit-button--icon" aria-label={t('Copy pairing link')} onClick={() => void env.copy(invitation!.url).then(() => toaster.show({kind: 'success', title: t('Pairing link copied')}))}>
            <Copy size={16} strokeWidth={1.75} aria-hidden />
          </button></div> : null}
        {canUseInvitation ? <p className="settings-row__description">{withCode(t('For the Aux CLI on another computer, run `aux pair` and paste this link.'))}</p> : null}
        {asking ? <div className="settings-pairing-approval"><p>{question(asking)}</p>
          <button type="button" className="kit-button kit-button--secondary" disabled={working} onClick={() => void answer(false)}>{t('Decline')}</button>
          <button type="button" className="kit-button kit-button--default" disabled={working} onClick={() => void answer(true)}>{t('Allow')}</button>
        </div> : conflict ? <p className="settings-row__description" role="alert">{t('This pairing code was used by more than one device, so neither was allowed. Generate a new code to start again.')}</p>
          : expired ? <p className="settings-row__description" role="status">{connecting ? t('The pairing link expired before {1} connected.', connecting.name) : t('This pairing code has expired.')}</p>
          : connecting ? <p className="settings-row__description">{t('Connecting {1}…', connecting.name)}</p>
          : <><PendingSignIns env={env} inline /><p className="settings-row__description">{t('Waiting for your phone…')}</p></>}
      </Dialog>
      <Confirm question={revokeId ? {title: t('Remove this phone?'), description: t('It will need a new pairing link to reconnect.'), action: t('Remove')} : undefined}
        onAnswer={confirmed => { const id = revokeId; setRevokeId(undefined); if (confirmed && id) void revoke(id); }} />
    </>
  );
}

/** What the person is asked about a device that waits: how it came, and for a phone that isn't signed in, its sign-in too. */
function question(asking: Asking) {
  const {name, route} = asking;
  if (route === 'account') return t('Allow {1} to sign in to your Aux account and connect to this Mac? It scanned this pairing code.', name);
  if ('local' in asking && asking.local) return t('Allow {1} to connect to this Mac? It is on your network, and pairs with this Mac only, without your Aux account.', name);
  return route === 'relay' ? t('Allow {1} to connect to this Mac? It is connecting through Aux’s relay, from another network. Allow it only if this is your device.', name) : t('Allow {1} to connect to this Mac? It is on your network.', name);
}
