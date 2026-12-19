import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime.js';
import {ChevronRight, CornerDownLeft, Laptop, LogIn, LogOut, Upload} from 'lucide-react';
import {useEffect, useRef, useState, type ReactNode} from 'react';
import {usePolled, useSlice, type Env} from '../env.ts';
import {Badge, Confirm, Dialog, Failed, Group, Page, PressableRow, Row, RowMenu, Section, Skeleton, Spinner, Switch, Why} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';
import {keyFileName, keyFileText, newRecoveryKey} from '../../platform/recovery-key.ts';
import * as rules from './account.ts';
import {untilRemoteConnected, type RemoteStatus} from './developers.ts';
import type {Account as AccountRecord, Device, KeyStatus, Overview, Profile, SignInRequest} from './account.ts';
import {t} from '../../strings/t.ts';
import {auxAddress} from '../../platform/pages.ts';
import {BADGE_SEEN_KEY, badgeDigits, memberOf} from '../../kit/badge.ts';
import {BadgeOverlay} from '../../kit/Lanyard.tsx';

dayjs.extend(relativeTime);
const {SIGN_IN} = rules;
const input = async (env: Env) => ({accountId: (await env.daemon.binding()).accountId});

const AVATAR_SIZE = 40, AVATAR_DOTS = rules.halftoneDots(AVATAR_SIZE);
/** The photo, else the sidebar's default picture: the initial on a faint disc carrying the halftone. A photo that doesn't
 * load (its link signed for two hours has run out, or the service can't be reached) shows the default picture too, never a
 * broken image; a new link tries again. */
function Avatar({profile}: {profile: Pick<AccountRecord, 'name' | 'email' | 'profileUrl'>}) {
  const [failed, setFailed] = useState<string>();
  return profile.profileUrl && profile.profileUrl !== failed ? (
    <img className="settings-avatar" src={profile.profileUrl} alt="" width={AVATAR_SIZE} height={AVATAR_SIZE} onError={() => setFailed(profile.profileUrl)} />
  ) : (
    <span className="settings-avatar settings-avatar--monogram">
      <svg viewBox={`${-AVATAR_SIZE / 2} ${-AVATAR_SIZE / 2} ${AVATAR_SIZE} ${AVATAR_SIZE}`} aria-hidden>
        <circle className="settings-avatar__disc" r={AVATAR_SIZE / 2} />
        <path className="settings-avatar__dots" d={AVATAR_DOTS} />
      </svg>
      <span className="settings-avatar__initial">{rules.initials(profile)}</span>
    </span>
  );
}

/** The avatar is a button that uploads a new photo (settings-account.md, "Uploading the photo"). */
function AvatarUpload({env, profile, onChanged}: {env: Env; profile: Pick<AccountRecord, 'name' | 'email' | 'profileUrl'>; onChanged(profile: Profile): void}) {
  const chooser = useRef<HTMLInputElement>(null);
  const [isUploading, setUploading] = useState(false);
  const upload = async (file: File) => {
    setUploading(true);
    try {
      const form = new FormData();
      form.append('file', file);
      const response = await env.daemon.upload('/auth/me/avatar', form);
      const reply = (await response.json().catch(() => undefined)) as (Profile & {error?: string}) | undefined;
      if (!response.ok) throw new Error(reply?.error || t('Failed to upload profile image'));
      onChanged(reply as Profile);
      env.toaster.show({kind: 'success', title: t('Profile photo updated')});
    } catch (error) {
      env.toaster.show({kind: 'error', title: messageOf(error) || t('Failed to upload profile image')});
    }
    setUploading(false);
  };
  const label = profile.profileUrl ? t('Upload a new picture') : t('Upload profile picture');
  return (
    <>
      <button type="button" className="settings-avatar-button" aria-label={label} title={label} aria-busy={isUploading} disabled={isUploading} onClick={() => chooser.current?.click()}>
        <Avatar profile={profile} />
        <span className="settings-avatar-button__mark" aria-hidden>
          {isUploading ? <Spinner /> : <Upload size={16} strokeWidth={1.75} />}
        </span>
      </button>
      <input
        ref={chooser}
        type="file"
        hidden
        accept="image/jpeg,image/jpg,image/png,image/webp"
        onChange={event => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) void upload(file);
        }}
      />
    </>
  );
}

// ---- Profile (5)

/** A field whose text stays blurred until it is clicked or reached with the keyboard, and blurs again once focus leaves. The
 * blur is a copy of the text over the field: the field clips its own text, so a blur drawn inside it would end in a hard
 * edge, where the copy's fades out on every side. */
const Private = ({value, children}: {value: string; children: ReactNode}) => (
  <span className="settings-private">
    {children}
    <span className="settings-private__haze" aria-hidden>
      {value}
    </span>
  </span>
);

function ProfileSection({env, profile, onChanged, onSignOut}: {env: Env; profile: Pick<AccountRecord, 'name' | 'email' | 'profileUrl' | 'memberNumber' | 'memberSince'>; onChanged(profile: Profile): void; onSignOut(): void}) {
  const saved = rules.shownName(profile);
  // The account's member badge (kit/Lanyard.tsx), hung over the page from this row; opening it here counts as seen, so New
  // Tab doesn't offer it again.
  const member = memberOf(profile);
  const [isBadgeOpen, setBadgeOpen] = useState(false);
  const openBadge = () => (setBadgeOpen(true), member ? void env.profile?.set(BADGE_SEEN_KEY, member.number).catch(() => {}) : undefined);
  const [typed, setTyped] = useState(saved);
  const [isSaving, setSaving] = useState(false);
  // A name that arrives, or was saved, shows in the field only while the field still shows the one before it: a name
  // being typed as the profile arrives stays.
  const followed = useRef(saved);
  useEffect(() => {
    setTyped(now => (now === followed.current ? saved : now));
    followed.current = saved;
  }, [saved]);
  const save = async () => {
    const next = rules.nameToSave(typed, profile);
    if (!next || isSaving) return;
    if ('error' in next) return env.toaster.show({kind: 'error', title: next.error});
    setSaving(true);
    try {
      const profile = (await env.daemon.mutate('accounts.auth.updateProfile', {...(await input(env)), name: next.save})) as Profile;
      // What was typed is what was saved: the field shows the name as the account now holds it.
      followed.current = typed;
      onChanged(profile);
      env.toaster.show({kind: 'success', title: t('Profile updated')});
    } catch (error) {
      env.toaster.show({kind: 'error', title: messageOf(error) || t('Failed to update profile')});
    }
    setSaving(false);
  };
  return (
    <Section title={t('Profile')}>
      <Group>
        <Row title={t('Avatar')}>
          <AvatarUpload env={env} profile={profile} onChanged={onChanged} />
        </Row>
        <Row title={t('Your name')}>
          <span className="settings-buttons">
            {isSaving ? <Spinner /> : null}
            <Private value={typed}>
              <input className="kit-input" aria-label={t('Your name')} placeholder="e.g. Rob Ert" value={typed} disabled={isSaving} onChange={event => setTyped(event.target.value)} onBlur={() => void save()} onKeyDown={event => (event.key === 'Enter' && !event.nativeEvent.isComposing ? void save() : event.key === 'Escape' ? setTyped(rules.shownName(profile)) : undefined)} />
            </Private>
          </span>
        </Row>
        <Row title={t('Email')}>
          <Private value={profile.email ?? ''}>
            <input className="kit-input settings-email" dir="ltr" aria-label={t('Email')} readOnly value={profile.email ?? ''} />
          </Private>
        </Row>
        {member ? <PressableRow title={t('Member number')} description={t('See your Aux badge and share it.')} trailing={<span className="settings-member-number" dir="ltr">№ {badgeDigits(member.number)}</span>} onPress={openBadge} /> : null}
        <PressableRow title={t('Sign out')} description={t('Keep your data on this Mac in local mode')} trailing={<LogOut size={16} strokeWidth={1.75} aria-hidden />} onPress={onSignOut} />
      </Group>
      {isBadgeOpen && member ? <BadgeOverlay member={member} onClose={() => setBadgeOpen(false)} /> : null}
    </Section>
  );
}

// ---- Approving a sign-in from another device (6)

/** A request that pairs (`pairing`) says so before its code is typed: approving it lets the device control this Mac. The
 * code is looked up as soon as it is complete, so the device's own name, from inside its sealed request, shows before
 * Approve; Approve decides what that lookup found. With Remote Control off, approving a request that pairs turns it on. */
function ApproveDialog({env, account, request, onClose}: {env: Env; account: AccountRecord; request: SignInRequest; onClose(isApproved: boolean): void}) {
  const {daemon} = env, pairs = request.pairing === true;
  const [code, setCode] = useState('');
  const [found, setFound] = useState<{code: string; deviceName: string}>();
  const [isRemoteOff, setRemoteOff] = useState(false);
  const [error, setError] = useState('');
  const [isSubmitting, setSubmitting] = useState(false);
  useEffect(() => {
    if (pairs) void input(env).then(binding => daemon.query('remoteControl.status', binding)).then(status => setRemoteOff((status as {status?: string}).status === 'disabled'), () => {});
  }, [pairs]);
  // Steps 1 to 3, once the code is complete: the profile, the request's expiry, and the lookup.
  useEffect(() => {
    setFound(undefined);
    // A request that pairs is confirmed by a pairing code only: ten characters, starting with a zero.
    if (!rules.isCode(code) || (pairs && !rules.isPairingCode(code))) {
      if (pairs && code.length === rules.PAIRING_CODE_LENGTH) setError(t('Enter the ten-character code it shows, starting with 0.'));
      return;
    }
    let isCurrent = true;
    setError('');
    void (async () => {
      const binding = await daemon.binding();
      if (env.host.isIncognito || String(binding.accountId) !== env.accountId) throw new Error(rules.CODE_REFUSALS.profile);
      if (new Date(request.expiresAt).getTime() <= Date.now()) throw new Error(rules.CODE_REFUSALS.expired);
      const looked = (await daemon.mutate('accounts.deviceCodeLookup', {accountId: binding.accountId, userCode: code, id: request.requestId})) as {requestId?: string; userId?: string; deviceName?: string; pairing?: boolean} | null;
      if (looked?.requestId !== request.requestId || (looked.userId !== undefined && looked.userId !== account.userId)) throw new Error(rules.CODE_REFUSALS.mismatch);
      // What the code opened must be what the list said: a request that pairs, or one that only signs in.
      if ((looked.pairing === true) !== pairs) throw new Error(t('This request isn’t what the list showed. Close this dialog, look at the list again, and confirm the request there.'));
      return looked.deviceName || request.deviceName;
    })().then(deviceName => isCurrent && setFound({code, deviceName}), problem => isCurrent && setError(messageOf(problem) || rules.CODE_REFUSALS.mismatch));
    return () => void (isCurrent = false);
  }, [code]);
  const remoteStatus = async (accountId: number) => (await daemon.query('remoteControl.status', {accountId})) as RemoteStatus;
  const isRemoteControlOff = async (accountId: number) => (await remoteStatus(accountId)).status === 'disabled';
  /** Steps 4 and 5, on what the lookup found; a refusal approves nothing. A request that pairs is approved only once this Mac
   * is connected to the account through the relay and pairs devices, so the device can reach it as soon as it is signed
   * in. Remote Control is turned on here when it is off now, and turned off again only when the approval surely didn't happen
   * (the request is still waiting) and it is still on: if the service may have taken the approval, the device needs it on,
   * and it stays on. */
  const approve = async () => {
    if (found?.code !== code) throw new Error(rules.CODE_REFUSALS.invalid);
    const binding = await daemon.binding(), accountId = binding.accountId;
    const now = (await daemon.query('accounts.get', {accountId})) as AccountRecord;
    if (now.userId !== account.userId || now.profileId !== account.profileId) throw new Error(rules.CODE_REFUSALS.changed);
    let turnedOn = false;
    try {
      if (pairs && (await isRemoteControlOff(accountId))) {
        turnedOn = true;
        await daemon.mutate('remoteControl.enable', {accountId});
      }
      if (pairs) await untilRemoteConnected(() => remoteStatus(accountId), remote => remote.direct?.enrolled === true);
      await daemon.mutate('accounts.deviceCodeDecide', {accountId, userCode: code, id: request.requestId, expectedAccountId: account.userId, decision: 'approve'});
    } catch (problem) {
      const stillWaiting = async () => ((await daemon.query('accounts.deviceCodePending', {accountId})) as {requests: SignInRequest[]}).requests.some(each => each.requestId === request.requestId);
      if (!turnedOn || !(await stillWaiting().catch(() => false)) || (await isRemoteControlOff(accountId).catch(() => true))) throw problem;
      await daemon.mutate('remoteControl.disable', {accountId});
      throw new Error(`${messageOf(problem) || t('Could not approve this sign-in.')} ${t('Remote Control is off again, as it was before.')}`);
    }
  };
  const submit = async () => {
    setSubmitting(true);
    setError('');
    try {
      await approve();
      env.toaster.show({kind: 'success', title: pairs ? t('{1} is signed in and pairs with this Mac now.', found!.deviceName) : t('Sign-in approved. Continue on the device you’re signing in.')});
      onClose(true);
    } catch (problem) {
      setError(messageOf(problem) || t('Could not approve this sign-in.'));
    }
    setSubmitting(false);
  };
  const isReady = found?.code === code, length = rules.codeLength(code, pairs);
  return (
    <Dialog
      title={pairs ? t('Sign in and control this Mac') : t('Sign in to Aux')}
      description={pairs ? t('Enter the code {1} shows. Approving signs it in to your Aux account and lets it control this Mac through Remote Control: it can run tasks in Aux here, with your sign-ins.', request.deviceName) : t('Enter the code shown on the device you’re signing in.')}
      isOpen
      width={384}
      canDismiss={!isSubmitting}
      onClose={() => onClose(false)}
      footer={
        <button type="button" className="kit-button kit-button--default settings-approve" disabled={isSubmitting || !isReady} onClick={() => void submit()}>
          {isSubmitting ? <Spinner /> : null}
          {!pairs ? t('Approve sign-in') : isRemoteOff ? t('Turn on Remote Control and pair') : t('Approve and pair')}
        </button>
      }
    >
      <label className="settings-user-code" dir="ltr">
        <input dir="ltr" aria-label={length === rules.PAIRING_CODE_LENGTH ? t('Ten-character pairing code') : t('Eight-character sign-in code')} autoFocus autoComplete="off" spellCheck={false} value={code} onChange={event => setCode(rules.typedCode(event.target.value, pairs))} onKeyDown={event => (event.key === 'Enter' && !event.nativeEvent.isComposing && isReady && !isSubmitting ? void submit() : undefined)} />
        <span aria-hidden data-length={length}>
          {Array.from({length}, (_, at) => (
            <span key={at} data-current={at === code.length}>
              {code[at] ?? ''}
            </span>
          ))}
        </span>
      </label>
      <dl className="settings-facts">
        <dt>{t('Account')}</dt>
        <dd dir="ltr">{account.email}</dd>
        <dt>{t('Device')}</dt>
        <dd>{found?.deviceName ?? request.deviceName}</dd>
      </dl>
      {pairs && isRemoteOff ? <p className="settings-row__description">{t('Remote Control is off on this Mac. Approving turns it on, so this device can reach it.')}</p> : null}
      {error ? (
        <p className="settings-alert" role="alert">
          {error}
        </p>
      ) : null}
    </Dialog>
  );
}

/** Sign-ins another device asked for with this account's email, each confirmed with the code that device shows. Listed on
 * Account, and also where a phone is set up: under Remote Control and, `inline`, in the pairing dialog, since a phone signs
 * in before it pairs. A request the open pairing dialog offers (`inPairing`) is answered there instead. Without `account` it
 * reads the account itself. */
export function PendingSignIns({env, account, inline = false}: {env: Env; account?: AccountRecord; inline?: boolean}) {
  const [read, setRead] = useState<AccountRecord>();
  useEffect(() => void (account ? undefined : input(env).then(binding => env.daemon.query('accounts.get', binding)).then(found => setRead(found as AccountRecord), () => {})), [account]);
  const owner = account ?? read;
  const [pending, askAgain] = usePolled<SignInRequest[]>(async () => ((await env.daemon.query('accounts.deviceCodePending', await input(env)).catch(() => ({requests: []}))) as {requests: SignInRequest[]}).requests.filter(request => !request.inPairing), () => rules.PENDING_POLL_MS);
  const [confirming, setConfirming] = useState<SignInRequest>();
  if (!owner || owner.mode !== 'cloud' || !pending?.length) return null;
  const confirm = (request: SignInRequest) => (
    <button type="button" className={`kit-button kit-button--${inline ? 'default' : 'outline kit-button--sm'}`} onClick={() => setConfirming(request)}>
      {t('Confirm')}
    </button>
  );
  const dialog = confirming ? <ApproveDialog env={env} account={owner} request={confirming} onClose={isApproved => (setConfirming(undefined), isApproved ? askAgain() : undefined)} /> : null;
  if (inline)
    return (
      <>
        {pending.map(request => (
          <div key={request.requestId} className="settings-pairing-approval">
            <p>{t('{1} is asking to sign in to your Aux account first. Confirm it with the code it shows, then it pairs here.', request.deviceName)}</p>
            {confirm(request)}
          </div>
        ))}
        {dialog}
      </>
    );
  return (
    <Section title={t('Sign-in requests')}>
      <Group>
        {pending.map(request => {
          const at = dayjs(request.createdAt).format('MMM D, YYYY h:mm A');
          return (
            <Row key={request.requestId} title={request.deviceName} description={request.pairing ? t('Asks to control this Mac. Requested {1}', at) : t('Login requested {1}', at)}>
              {confirm(request)}
            </Row>
          );
        })}
      </Group>
      {dialog}
    </Section>
  );
}

// ---- Devices (7)

function Devices({env, accountId, onSignOutHere}: {env: Env; accountId: number | undefined; onSignOutHere(): void}) {
  const [devices, setDevices] = useState<Device[] | 'failed'>();
  const [asking, setAsking] = useState<Device>();
  const load = () => input(env).then(account => env.daemon.query('accounts.auth.devices', account)).then(list => setDevices(list as Device[]), () => setDevices('failed'));
  useEffect(() => {
    void load();
    return env.subscribe?.(
      ['devices:updated'],
      event => {
        if (accountId !== undefined && event.data.accountId !== undefined && event.data.accountId !== accountId) return;
        if (Array.isArray(event.data.devices)) setDevices(event.data.devices as Device[]);
        else void load();
      },
      () => void load(),
    );
  }, [accountId]);
  const signOut = async (device: Device) => {
    try {
      const account = await input(env);
      await env.daemon.mutate('accounts.auth.signOutDevice', {...account, deviceId: device.id});
      env.toaster.show({kind: 'success', title: t('Device signed out')});
      await load();
    } catch (error) {
      env.toaster.show({kind: 'error', title: messageOf(error) || t('Failed to sign out device')});
    }
  };
  return (
    <Section title={t('Devices')}>
      <Group>
        {devices === undefined ? (
          <div className="settings-row">
            <Skeleton width={24} height={24} />
            <span className="settings-row__label">
              <Skeleton width={112} height={16} />
              <Skeleton width={192} height={12} />
            </span>
          </div>
        ) : devices === 'failed' ? (
          <Failed title={t('Devices unavailable')} description={t('Aux could not load active cloud sessions')} onRetry={() => (setDevices(undefined), void load())} />
        ) : !devices.length ? (
          <Row title={t('No tracked devices')} description={t('No active device sessions were found for this account')} />
        ) : (
          devices.map(device => (
            <div key={device.id} className="settings-row settings-device">
              <Laptop size={24} strokeWidth={1.5} aria-hidden />
              <span className="settings-row__label">
                <span className="settings-row__title">
                  {rules.deviceName(device)} {device.isCurrent ? <Badge>{t('This device')}</Badge> : null}
                </span>
                <span className="settings-row__description">{rules.deviceLine(device, at => dayjs(at).fromNow())}</span>
              </span>
              <RowMenu label={t('Actions for {1}', rules.deviceName(device))} actions={[{label: device.isCurrent ? t('Sign out this device') : t('Sign out device'), isDestructive: true, onPress: () => (device.isCurrent ? onSignOutHere() : setAsking(device))}]} />
            </div>
          ))
        )}
      </Group>
      <Confirm
        question={asking && {title: t('Sign out device?'), description: t('This signs out {1} from your Aux account. Local data on that device is not deleted.', rules.deviceName(asking)), action: t('Sign out')}}
        onAnswer={isConfirmed => {
          if (isConfirmed && asking) void signOut(asking);
          setAsking(undefined);
        }}
      />
    </Section>
  );
}


const readNow = async (env: Env) => {
  const account = await input(env);
  const [profile, status] = await Promise.all([env.daemon.query('accounts.auth.me', account) as Promise<Profile>, env.daemon.query('accounts.auth.syncKeyStatus', account) as Promise<KeyStatus>]);
  return {account, userId: profile.userId, status};
};

const Enter = () => <CornerDownLeft size={16} strokeWidth={1.75} className="settings-recovery__enter" aria-hidden />;

function RecoveryKeyDialog({env, onClose, onSaved}: {env: Env; onClose(): void; onSaved(): void}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [key, setKey] = useState<{words: string[]; entropyB64: string; positions: number[]; generatedAt: Date}>();
  const [snapshot, setSnapshot] = useState<rules.Snapshot>();
  const [step, setStep] = useState<'key' | 'confirm'>('key');
  const [isSaved, setSaved] = useState(false);
  const [isTicked, setTicked] = useState(false);
  const [typed, setTyped] = useState(['', '', '']);
  const [isWorking, setWorking] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [isByKeyboard, setByKeyboard] = useState(false);
  const saveButton = useRef<HTMLButtonElement>(null), tickBox = useRef<HTMLInputElement>(null);
  const changed = t('The account changed. Open browser data recovery again.');
  const close = () => (isWorking ? undefined : (setKey(undefined), onClose()));
  useEffect(() => {
    dialog.current?.showModal();
    void readNow(env).then(
      ({userId, status}) => {
        if (status.syncGeneration === undefined) return setProblem(changed);
        setSnapshot({userId, syncGeneration: status.syncGeneration});
        try {
          setKey({...newRecoveryKey(), positions: rules.confirmPositions(Math.random), generatedAt: new Date()});
        } catch (error) {
          setProblem(messageOf(error) || t('Could not create your recovery key.'));
        }
      },
      error => setProblem(messageOf(error) || changed),
    );
  }, []);
  // While a key is shown, leaving asks first; hiding the page closes the dialog and forgets the key (9a, "Leaving").
  useEffect(() => {
    if (!key) return;
    const ask = (event: BeforeUnloadEvent) => event.preventDefault();
    const hide = () => (setKey(undefined), onClose());
    window.addEventListener('beforeunload', ask);
    window.addEventListener('pagehide', hide);
    return () => (window.removeEventListener('beforeunload', ask), window.removeEventListener('pagehide', hide));
  }, [key !== undefined]);
  const copyKey = () =>
    key && void env.copy(key.words.join(' ')).then(
      () => (env.toaster.show({kind: 'success', title: t('Copied')}), setSaved(true), setProblem(undefined)),
      () => env.toaster.show({kind: 'error', title: t('Could not copy')}),
    );
  const saveFile = () => {
    if (!key) return;
    try {
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([keyFileText(key.words, key.generatedAt)], {type: 'text/plain;charset=utf-8'}));
      link.download = keyFileName(key.generatedAt);
      link.click();
      URL.revokeObjectURL(link.href);
      setSaved(true);
      setProblem(undefined);
    } catch (error) {
      setProblem(messageOf(error) || t('Could not save your recovery key.'));
    }
  };
  const finish = async () => {
    if (!key || !snapshot) return;
    if (!rules.isConfirmed(key.words, key.positions, typed)) return setProblem(t('Those words don’t match your new recovery key.'));
    setWorking(true);
    setProblem(undefined);
    try {
      const now = await readNow(env);
      if (!rules.isSameAccount(snapshot, now.userId, now.status)) throw new Error(changed);
      await env.daemon.mutate('accounts.auth.enrollSyncKeyRecovery', {...now.account, expectedUserId: snapshot.userId, expectedSyncGeneration: snapshot.syncGeneration, recoveryEntropyB64: key.entropyB64});
      setKey(undefined);
      onSaved();
    } catch (error) {
      setProblem(messageOf(error) || t('Could not enable browser data recovery.'));
      setWorking(false);
    }
  };
  const isKey = step === 'key';
  /** Next on the key step: on to the confirmation once the key is kept and the box ticked; before that, the line under the
   * key says which is left and that control takes the focus. */
  const next = () => {
    const missing = rules.recoveryKeyNext({isSaved, isTicked});
    if (!missing) return (setProblem(undefined), setStep('confirm'));
    setProblem(missing.problem);
    (missing.focus === 'save' ? saveButton : tickBox).current?.focus();
  };
  return (
    <dialog
      ref={dialog}
      className="kit-dialog kit-dialog--modal settings-recovery"
      aria-labelledby="settings-recovery-title"
      // As the kit's Dialog: no Escape while finishing, and a close the browser makes itself is the page's close too.
      closedby={isWorking ? 'none' : 'closerequest'}
      onCancel={event => (event.target === event.currentTarget && event.cancelable ? (event.preventDefault(), close()) : undefined)}
      onClose={event => (event.target === event.currentTarget ? close() : undefined)}
      onClick={event => (event.target === dialog.current ? close() : undefined)}
    >
      <form
        className="settings-recovery__form"
        onKeyDown={event => (event.key === 'Tab' ? setByKeyboard(true) : undefined)}
        onSubmit={event => {
          event.preventDefault();
          if (isKey) return key ? next() : undefined;
          void finish();
        }}
      >
        <header className="settings-recovery__header">
          <h2 id="settings-recovery-title">{isKey ? t('Keep your recovery key') : t('Confirm your recovery key')}</h2>
          <p>{isKey ? t('Save this key to recover your encrypted browser data.') : t('Type these words from the recovery key you just saved.')}</p>
        </header>
        <div className="settings-recovery__body">
          {isKey && !key && !problem ? <Spinner /> : null}
          {isKey && key ? (
            <>
              <div className="settings-recovery__words" dir="ltr">
                {[0, 3, 6, 9].map(start => (
                  <div key={start}>
                    {key.words.slice(start, start + 3).map((word, index) => (
                      <span key={start + index}>
                        <span>{`${String(start + index + 1).padStart(2, '0')}.`}</span>
                        {word}
                      </span>
                    ))}
                  </div>
                ))}
              </div>
              <label className="settings-recovery__tick">
                <input ref={tickBox} type="checkbox" className="kit-checkbox" checked={isTicked} onChange={event => (setTicked(event.target.checked), event.target.checked && isSaved ? setProblem(undefined) : undefined)} />
                <span>
                  {t('I understand that I need this to recover my browser data.')}
                  <span>{t('Download and save it somewhere safe.')}</span>
                </span>
              </label>
            </>
          ) : null}
          {!isKey && key ? (
            <div className="settings-recovery__fields" dir="ltr" data-quiet={!isByKeyboard || undefined}>
              {key.positions.map((position, index) => (
                <input
                  key={position}
                  className="kit-input"
                  aria-label={t('Recovery word {1}', position + 1)}
                  placeholder={String(position + 1).padStart(2, '0')}
                  autoComplete="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  required
                  autoFocus={index === 0}
                  disabled={isWorking}
                  value={typed[index]}
                  onChange={event => setTyped(rules.fillWords(typed, index, event.target.value))}
                />
              ))}
            </div>
          ) : null}
          {problem ? (
            <p className="settings-recovery__problem" role="alert">
              {problem}
            </p>
          ) : null}
          <Why reason={problem || !key || isWorking ? undefined : isKey ? (!isSaved ? t('Save the file or copy the key to continue.') : !isTicked ? t('Tick the box to continue.') : undefined) : typed.some(word => !word) ? t('Type the three words to continue.') : undefined} />
        </div>
        <footer className="settings-recovery__footer">
          {isKey ? (
            <button type="button" className="kit-button kit-button--secondary" disabled={isWorking} onClick={close}>
              {t('Cancel')}
            </button>
          ) : (
            <button type="button" className="kit-button kit-button--outline" disabled={isWorking} onClick={() => (setTyped(['', '', '']), setProblem(undefined), setStep('key'))}>
              {t('Back')}
            </button>
          )}
          <span className="settings-recovery__end">
            {isKey ? (
              <>
                <button type="button" className="kit-button kit-button--outline" disabled={!key || isWorking} onClick={copyKey}>
                  {t('Copy')}
                </button>
                <button ref={saveButton} type="button" className={`kit-button ${isSaved ? 'kit-button--outline' : 'kit-button--default'}`} disabled={!key || isWorking} onClick={saveFile}>
                  {t('Save file')}
                </button>
                <button type="submit" className="kit-button kit-button--default" disabled={!key}>
                  {t('Next')}
                  <Enter />
                </button>
              </>
            ) : (
              <button type="submit" className="kit-button kit-button--default" disabled={isWorking || typed.some(word => !word)}>
                {isWorking ? <Spinner /> : null}
                {t('Finish')}
                <Enter />
              </button>
            )}
          </span>
        </footer>
      </form>
    </dialog>
  );
}

// ---- Sync, what syncs and recovery (8, 9)

function Sync({env, needsSignIn}: {env: Env; needsSignIn: boolean}) {
  const {daemon, toaster} = env;
  const settings = useSlice(env.settings.settings);
  const isSaving = useSlice(env.settings.pending).has('experimental');
  const experimental = (settings?.experimental as Record<string, unknown> | undefined) ?? {};
  const [overview, askOverview] = usePolled<Overview | undefined>(async () => (await daemon.query('sync.overview', await input(env)).catch(() => undefined)) as Overview | undefined, rules.syncPollMs);
  const restored = rules.chatRestore(overview);
  const [isStarting, setStarting] = useState(false);
  const [isAskingKeys, setAskingKeys] = useState(false);
  const [key, setKey] = useState<KeyStatus | 'failed'>();
  const [isSavingKey, setSavingKey] = useState(false);
  const readKey = () => input(env).then(account => daemon.query('accounts.auth.syncKeyStatus', account)).then(status => setKey(status as KeyStatus), () => setKey('failed'));
  useEffect(() => void readKey(), []);
  const cannotChange = settings === undefined || isSaving || needsSignIn;
  /** Whether the switch was saved. */
  const flag = async (name: string, isOn: boolean) => {
    const isSaved = await env.settings.patch('experimental', rules.syncFlagPatch(name, isOn));
    // The status follows the switch now, not at the next poll (30 s while up to date).
    askOverview();
    return isSaved;
  };
  const removeKeys = async () => {
    try {
      const reply = (await daemon.mutate('sync.removeSyncedApiKeys', await input(env))) as {removed?: number | boolean} | null;
      toaster.show({kind: 'success', title: reply?.removed ? t('Synced API keys removed') : t('No synced API keys to remove')});
    } catch (error) {
      toaster.show({kind: 'error', title: messageOf(error) || t('Failed to remove synced API keys')});
    }
  };
  const state = rules.syncState(overview);
  const last = rules.lastSynced(overview);
  const status = typeof key === 'object' ? key : undefined;
  const control = rules.recoveryControl(status, key === 'failed');
  return (
    <>
      <Section title={t('Sync')}>
        <Group>
          <Row title={t('Sync')} description={t('Sync your Spaces, pins and agent data across devices.')}>
            <Switch label={t('Sync')} isOn={experimental.sync === true} isDisabled={cannotChange} onChange={isOn => void flag('sync', isOn)} />
          </Row>
          <Row title={t('Sync status')} description={rules.syncText(overview)}>
            <button
              type="button"
              className="kit-button kit-button--outline"
              disabled={isStarting || state === 'off' || state === 'loading'}
              onClick={() => {
                setStarting(true);
                void input(env)
                  .then(account => daemon.mutate('sync.trigger', account))
                  .then(askOverview, error => toaster.show({kind: 'error', title: messageOf(error) || t('Could not start sync.')}))
                  .finally(() => setStarting(false));
              }}
            >
              {t('Sync now')}
            </button>
          </Row>
          {overview?.oversizedAgentFiles?.length ? <Row title={t('Files kept on this Mac')}
            description={t('These files exceed the {1} MiB sync limit. They stay on this Mac. {2}', Math.round((overview.agentFileLimit ?? 2 * 1024 ** 2) / (1024 ** 2)), overview.oversizedAgentFiles.join(', '))} /> : null}
          {last !== undefined ? <Row title={t('Last synced')} description={new Date(last).toLocaleString()} /> : null}
          {restored ? <Row title={t('Chat restore')} description={t('{1} of {2} chats restored', restored.completed, restored.total)} /> : null}
          {needsSignIn ? (
            <>
              <Row title={t('Sync needs attention')} description={t('Sign in again on this device so Aux can verify your account and resume sync.')}>
                <Badge>{t('Needs sign-in')}</Badge>
              </Row>
              <PressableRow title={t('Sign in again')} description={t('Resume sync on this device')} trailing={<LogIn size={16} strokeWidth={1.75} aria-hidden />} onPress={() => env.open(SIGN_IN)} />
            </>
          ) : null}
          <Row title={t('Browser data recovery')} description={rules.recoveryText(status, key === 'failed' ? t('Could not load the recovery status.') : undefined)}>
            {control === 'spinner' ? (
              <Spinner />
            ) : control === 'retry' ? (
              <button type="button" className="kit-button kit-button--outline" onClick={() => (setKey(undefined), void readKey())}>
                {t('Retry')}
              </button>
            ) : null}
            { }
            {status?.recoveryConfigured ? (
              <span className="settings-recovery__saved">
                <Switch label={t('Browser data recovery')} isOn isDisabled onChange={() => {}} />
              </span>
            ) : null}
            {control === 'recover' ? (
              <button type="button" className="kit-button kit-button--outline" onClick={() => env.open('aux-setup.html#/auth/recovery?purpose=encrypted-data')}>
                {t('Recover')}
              </button>
            ) : control === 'enable' || control === 'regenerate' ? (
              <button type="button" className="kit-button kit-button--outline" disabled={!rules.canSaveRecovery(status) || needsSignIn} onClick={() => setSavingKey(true)}>
                {control === 'enable' ? t('Enable') : t('Regenerate')}
              </button>
            ) : null}
          </Row>
        </Group>
      </Section>
      {isSavingKey ? (
        <RecoveryKeyDialog
          env={env}
          onClose={() => setSavingKey(false)}
          onSaved={() => (setSavingKey(false), toaster.show({kind: 'success', title: t('Browser data recovery enabled.')}), void readKey())}
        />
      ) : null}
      <Section title={t('What syncs')}>
        <Group>
          {rules.SYNC_KINDS.map(kind => (
            <Row key={kind.flag} title={kind.title} description={kind.description}>
              <Switch label={kind.title} isOn={experimental[kind.flag] === true} isDisabled={cannotChange} onChange={isOn => void flag(kind.flag, isOn).then(isSaved => (isSaved && kind.flag === 'syncApiKeys' && !isOn ? setAskingKeys(true) : undefined))} />
            </Row>
          ))}
          <PressableRow title={t('Choose which Spaces sync')} description={t('Keep a Space on this Mac only, or export Spaces to a file.')} trailing={<ChevronRight size={16} strokeWidth={1.75} aria-hidden />} onPress={() => env.navigate('spaces')} />
        </Group>
      </Section>
      <Dialog
        title={t('Remove synced API keys?')}
        description={t('Your account keeps an encrypted copy of your API keys. Remove it, or keep it for when you turn this back on. The keys on this Mac stay either way.')}
        isOpen={isAskingKeys}
        onClose={() => setAskingKeys(false)}
        footer={
          <>
            <button type="button" className="kit-button kit-button--secondary" onClick={() => setAskingKeys(false)}>
              {t('Keep')}
            </button>
            <button type="button" className="kit-button kit-button--destructive" onClick={() => (setAskingKeys(false), void removeKeys())}>
              {t('Remove')}
            </button>
          </>
        }
      />
    </>
  );
}

// ---- The page

export function Account({env}: {env: Env}) {
  const {daemon, toaster} = env;
  const [account, setAccount] = useState<AccountRecord>();
  const [needsSignIn, setNeedsSignIn] = useState(false);
  const [asked, setAsked] = useState(0);
  const [isAskingSignOut, setAskingSignOut] = useState(false);
  const [deleting, setDeleting] = useState<'asking' | 'deleting'>();
  const [deleteFailure, setDeleteFailure] = useState('');
  // Read again for the same signed-in user, the account keeps the profile `accounts.auth.me` merged into it (the photo, the
  // member number); any other answer replaces it.
  useEffect(() => void input(env).then(binding => daemon.query('accounts.get', binding)).then(found => setAccount(current => {
    const next = found as AccountRecord;
    return current && next.userId && current.id === next.id && current.userId === next.userId ? {...current, ...next} : next;
  }), () => {}), [asked]);
  const form = account ? rules.formOf(account) : undefined;
  const reread = () => setAsked(count => count + 1);
  // The page follows the account: signed out, deleted or revoked anywhere (another window's Account page, Remote Control,
  // the service), it is read again and shows the form that now holds, never one whose actions no longer apply. The same
  // after the socket was away, and when this profile's account changes.
  const shownId = useRef<number>(undefined);
  shownId.current = account?.id;
  useEffect(() => {
    const stops = [
      env.subscribe?.(['account:updated'], event => (shownId.current === undefined || event.data.accountId === shownId.current ? reread() : undefined), reread),
      daemon.onBindingChanged?.(reread),
    ];
    return () => stops.forEach(stop => stop?.());
  }, []);
  // The profile is asked for once per signed-in account; when it arrives it is merged into the account. A failure means
  // sign-in is needed.
  const signedInAs = form === 'signed-in' ? `${account?.id}:${account?.userId}` : undefined;
  useEffect(() => {
    setNeedsSignIn(false);
    if (!signedInAs) return;
    void input(env)
      .then(binding => daemon.query('accounts.auth.me', binding))
      .then(
        profile => setAccount(current => current && {...current, ...(profile as Profile)}),
        () => setNeedsSignIn(true),
      );
  }, [signedInAs]);
  const signOut = async () => {
    await input(env)
      .then(binding => daemon.mutate('accounts.auth.signOut', binding))
      .then(reread, error => toaster.show({kind: 'error', title: messageOf(error) || t('Could not sign out.')}));
  };
  const deleteAccount = async () => {
    setDeleteFailure('');
    setDeleting('deleting');
    try {
      await daemon.mutate('accounts.auth.deleteAccount', await input(env));
    } catch (error) {
      setDeleteFailure(messageOf(error) || t('Failed to delete account'));
      setDeleting('asking');
      return;
    }
    toaster.show({kind: 'success', title: t('Account deleted')});
    setDeleting(undefined);
    // The account stays on this Mac in local mode: the page reads it again and shows that form. When this profile now uses
    // another account, the app moves to it (the same address would not load the page again).
    reread();
    const {accountId} = await daemon.binding();
    if (accountId !== account?.id) env.replaceWith(auxAddress(`/u/${accountId}/settings/account`));
  };
  if (!account) return <Page title={t('Account')}>{null}</Page>;
  return (
    <Page title={t('Account')}>
      {form === 'local' ? (
        <Group>
          <Row title={t('You’re using Aux in local mode')} description={t('Sign in to sync your browser data.')} />
          <PressableRow title={t('Sign in')} trailing={<LogIn size={16} strokeWidth={1.75} aria-hidden />} onPress={() => env.open(SIGN_IN)} />
        </Group>
      ) : form === 'paused' ? (
        <>
          <Section title={t('Sync')}>
            <Group>
              <Row title={t('Sync is paused')} description={account.authPausedReason === 'token_revoked'
                ? t('This sign-in has been revoked. Sign in again here to resume sync.')
                : t('Sign in on this Mac to reconnect your devices and resume sync.')}>
                <Badge>{t('Paused')}</Badge>
              </Row>
              <PressableRow title={t('Sign in again')} description={t('Resume sync on this device')} trailing={<LogIn size={16} strokeWidth={1.75} aria-hidden />} onPress={() => env.open(SIGN_IN)} />
              <PressableRow title={t('Sign out on this device')} description={t('Keep your data in local mode')} trailing={<LogOut size={16} strokeWidth={1.75} aria-hidden />} onPress={() => setAskingSignOut(true)} />
            </Group>
          </Section>
          <Section title={t('Profile')}>
            <Group>
              <div className="settings-row settings-device">
                <Avatar profile={account} />
                <span className="settings-row__label">
                  <span className="settings-row__title">{rules.displayName(account)}</span>
                  <span className="settings-row__description">{account.email ? <span dir="ltr">{account.email}</span> : t('Saved on this device')}</span>
                </span>
              </div>
            </Group>
          </Section>
        </>
      ) : (
        <>
          <ProfileSection env={env} profile={account} onChanged={profile => setAccount({...account, ...profile})} onSignOut={() => setAskingSignOut(true)} />
          <PendingSignIns env={env} account={account} />
          <Devices env={env} accountId={account.id} onSignOutHere={() => setAskingSignOut(true)} />
          <Sync env={env} needsSignIn={needsSignIn} />
          <Section title={t('Danger zone')}>
            <Group>
              <Row title={t('Delete account')} description={t('Deactivate your account and remove synced cloud objects. This Mac keeps your data.')}>
                <button type="button" className="kit-button kit-button--destructive kit-button--sm" onClick={() => (setDeleteFailure(''), setDeleting('asking'))}>
                  {t('Delete')}
                </button>
              </Row>
            </Group>
          </Section>
          <Dialog
            title={t('Delete account?')}
            description={t('This deactivates your Aux account, signs out all devices and removes synced cloud objects. Account records may remain until they are purged. This Mac keeps your chats and settings in local mode.')}
            isOpen={deleting !== undefined}
            canDismiss={deleting !== 'deleting'}
            width={512}
            onClose={() => setDeleting(undefined)}
            error={deleteFailure}
            footer={
              <>
                <button type="button" className="kit-button kit-button--secondary" disabled={deleting === 'deleting'} onClick={() => setDeleting(undefined)}>
                  {t('Cancel')}
                </button>
                <button type="button" className="kit-button kit-button--destructive" disabled={deleting === 'deleting'} onClick={() => void deleteAccount()}>
                  {deleting === 'deleting' ? <Spinner /> : null}
                  {t('Delete account')}
                </button>
              </>
            }
          />
        </>
      )}
      <Confirm
        question={isAskingSignOut && form !== 'local' ? {title: t('Sign out on this device?'), description: t('Aux will switch to local mode.'), action: t('Sign out')} : undefined}
        onAnswer={isConfirmed => {
          setAskingSignOut(false);
          if (isConfirmed) void signOut();
        }}
      />
    </Page>
  );
}
