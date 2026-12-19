import {Copy, Download} from 'lucide-react';
import {useEffect, useRef, useState} from 'react';
import {failureText} from '../chat/session/reach.ts';
import {keyFileName, keyFileText, newRecoveryKey, entropyOf, recoveryKeyProblem, RECOVERY_WORDS} from '../platform/recovery-key.ts';
import {Confirm, Spinner, Why} from '../settings/kit/Kit.tsx';
import {confirmPositions, fillWords, isConfirmed, isSameAccount, type Snapshot} from '../settings/pages/account.ts';
import {t} from '../strings/t.ts';
import {canSubmitRecovery} from './auth.ts';
import {RecoveryWords, titleOf} from './Auth.tsx';
import type {SetupEnv} from './env.ts';
import {StepPage} from './Frame.tsx';
import type {StepProps} from './Steps.tsx';
import {confirmPrompt, forget, keepsRecoveryStep, RECOVERY_POLL_MS, RECOVERY_SLOW_MS, RECOVERY_STEP_KEY, recoveryNeed, type SyncKeyStatus} from './steps.ts';

const account = async (env: SetupEnv) => ({accountId: (await env.daemon.binding()).accountId});
type Key = {words: string[]; entropyB64: string; positions: number[]; generatedAt: Date};
/** Who and which generation the words are for, with the status read for them. */
const readNow = async (env: SetupEnv) => {
  const input = await account(env);
  const [profile, status] = await Promise.all([env.daemon.query('accounts.auth.me', input) as Promise<{userId?: string}>, env.daemon.query('accounts.auth.syncKeyStatus', input) as Promise<SyncKeyStatus>]);
  return {input, userId: profile?.userId, status};
};

export function RecoveryKey({env, onNext, onBack}: StepProps) {
  const [status, setStatus] = useState<SyncKeyStatus>();
  const [readFailure, setReadFailure] = useState<string>();
  const [round, setRound] = useState(0);
  const [isSlow, setSlow] = useState(false);
  const [key, setKey] = useState<Key>();
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [phase, setPhase] = useState<'key' | 'confirm'>('key');
  const [isTicked, setTicked] = useState(false);
  const [typed, setTyped] = useState(['', '', '']);
  const [fields, setFields] = useState<string[]>(() => Array<string>(RECOVERY_WORDS).fill(''));
  const [isWorking, setWorking] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [isAskingSkip, setAskingSkip] = useState(false);
  const hasLeft = useRef(false);
  const isDoneHere = env.session.getItem(RECOVERY_STEP_KEY) === 'done';
  const need = recoveryNeed(status);

  // Read until the key is here: a new account's first sync makes it, an account from before takes it at its first sync.
  // Sync is asked to run once, so the step never waits for its next pass.
  useEffect(() => {
    let isCurrent = true, hasAsked = false;
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      let next: SyncKeyStatus;
      try {
        next = (await env.daemon.query('accounts.auth.syncKeyStatus', await account(env))) as SyncKeyStatus;
      } catch (failure) {
        if (!isCurrent) return;
        setReadFailure(failureText(failure, t('Could not load the recovery status.')));
        return;
      }
      if (!isCurrent) return;
      setReadFailure(undefined);
      setStatus(next);
      if (recoveryNeed(next) !== 'wait') return;
      if (!hasAsked) (hasAsked = true), void account(env).then(input => env.daemon.mutate('sync.trigger', input)).catch(() => {});
      timer = setTimeout(() => void read(), RECOVERY_POLL_MS);
    };
    void read();
    const slow = setTimeout(() => setSlow(true), RECOVERY_SLOW_MS);
    return () => ((isCurrent = false), clearTimeout(timer), clearTimeout(slow));
  }, [round]);

  const goOn = () => {
    if (hasLeft.current) return;
    hasLeft.current = true;
    onNext();
  };
  // Nothing to do for this account: the step leaves the steps, in its own place in the history.
  useEffect(() => {
    if (!status || keepsRecoveryStep(need, isDoneHere)) return;
    env.session.setItem(RECOVERY_STEP_KEY, 'none');
    env.go('/onboarding/restore', undefined, 'replace');
  }, [need, isDoneHere]);

  // A fresh key once this Mac keeps the account's key, for who and which generation it is.
  useEffect(() => {
    if (need !== 'save' || key) return;
    void readNow(env).then(
      ({userId, status: now}) => {
        if (!userId || now.syncGeneration === undefined) return setProblem(t('The account changed. Sign in again to save your recovery key.'));
        setSnapshot({userId, syncGeneration: now.syncGeneration});
        setKey({...newRecoveryKey(), positions: confirmPositions(Math.random), generatedAt: new Date()});
      },
      error => setProblem(failureText(error, t('Could not create your recovery key.'))),
    );
  }, [need]);
  // While unsaved words are shown, closing the window asks first.
  useEffect(() => {
    if (!key) return;
    const ask = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, [key !== undefined]);

  const copyKey = () =>
    key && void navigator.clipboard.writeText(key.words.join(' ')).then(
      () => env.toaster.show({kind: 'success', title: t('Copied')}),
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
    } catch (error) {
      setProblem(failureText(error, t('Could not save your recovery key.')));
    }
  };
  const done = (title: string) => {
    env.session.setItem(RECOVERY_STEP_KEY, 'done');
    setKey(undefined);
    env.toaster.show({kind: 'success', title});
    goOn();
  };
  const save = async () => {
    if (!key || !snapshot || isWorking) return;
    if (!isConfirmed(key.words, key.positions, typed)) return setProblem(t('Those words don’t match your new recovery key.'));
    setWorking(true);
    setProblem(undefined);
    try {
      const now = await readNow(env);
      if (!isSameAccount(snapshot, now.userId, now.status)) throw new Error(t('The account changed. Sign in again to save your recovery key.'));
      await env.daemon.mutate('accounts.auth.enrollSyncKeyRecovery', {...now.input, expectedUserId: snapshot.userId, expectedSyncGeneration: snapshot.syncGeneration, recoveryEntropyB64: key.entropyB64});
      done(t('Recovery key saved.'));
    } catch (error) {
      setProblem(titleOf(error, t('Could not save your recovery key.')));
      setWorking(false);
    }
  };
  const enter = async (given: readonly string[] = fields) => {
    if (isWorking) return;
    // Words that are not a key never reach the daemon, and the line says what to fix.
    const recoveryEntropyB64 = entropyOf(given);
    if (!recoveryEntropyB64) return setProblem(recoveryKeyProblem(given) ?? t('Could not verify your recovery key.'));
    setWorking(true);
    setProblem(undefined);
    try {
      await env.daemon.mutate('accounts.auth.recoverSyncKey', {...(await account(env)), recoveryEntropyB64});
      done(t('Encrypted browser data recovered.'));
    } catch (error) {
      setProblem(titleOf(error, t('Could not verify your recovery key.')));
      setWorking(false);
    }
  };

  const back = onBack && (() => (forget(env.storage), onBack()));
  const skip = {label: t('Not now'), isSecondary: true, isDisabled: isWorking, onPress: () => (need === 'save' ? setAskingSkip(true) : goOn())};
  const problemLine = problem ? (
    <p className="setup-recovery-key__problem" role="alert">
      {problem}
    </p>
  ) : null;

  if (readFailure && !status)
    return (
      <StepPage hasMark={false} title={t('Save your recovery key')} subtitle={t('Your synced data is end-to-end encrypted. Your recovery key is the only way to open it on a new Mac.')} onBack={back} wayOn={skip}>
        <div className="setup-column setup-column--narrow">
          <div className="setup-restore-error" role="alert">
            <p>{readFailure}</p>
            <button type="button" className="kit-button kit-button--outline setup-button" onClick={() => setRound(value => value + 1)}>
              {t('Retry')}
            </button>
          </div>
        </div>
      </StepPage>
    );

  if (need === 'enter')
    return (
      <StepPage hasMark={false} title={t('Enter your recovery key')} subtitle={t('Your synced data is end-to-end encrypted. Enter the 12 words you saved to open it on this Mac.')} onBack={back} others={[{...skip, label: t('Skip for now')}]} wayOn={{label: isWorking ? t('Verifying…') : t('Continue'), isDisabled: !canSubmitRecovery(fields, isWorking), onPress: () => void enter()}}>
        <div className="setup-recovery-key">
          <RecoveryWords fields={fields} onChange={next => (setFields(next), setProblem(undefined))} isSubmitting={isWorking} onSubmit={given => void enter(given)} problem={problem} onProblem={setProblem} />
        </div>
      </StepPage>
    );

  if ((need === 'saved' || need === 'none') && isDoneHere)
    return <StepPage hasMark={false} title={t('Your recovery key is saved')} subtitle={t('This Mac has your sync key. Keep your 12 words somewhere safe: a new Mac needs them to open your synced data.')} onBack={back} wayOn={{label: t('Continue'), onPress: goOn}} />;

  if (need !== 'save' || !key)
    return (
      <StepPage hasMark={false} title={t('Getting your sync key ready')} subtitle={t('Your sync key is made and kept on this Mac. This takes a moment.')} onBack={back} wayOn={skip}>
        <div className="setup-column setup-column--narrow setup-recovery-key__wait" role="status">
          {problem ? problemLine : <Spinner />}
          {isSlow && !problem ? <p className="setup-muted">{t('This is taking longer than expected. You can save your recovery key later in Settings › Account.')}</p> : null}
        </div>
      </StepPage>
    );

  const isEscrow = status?.custodyMode === 'escrow';
  if (phase === 'confirm')
    return (
      <StepPage hasMark={false} title={t('Confirm your recovery key')} subtitle={confirmPrompt(key.positions)} onBack={isWorking ? undefined : () => (setTyped(['', '', '']), setProblem(undefined), setPhase('key'))} wayOn={{label: isWorking ? t('Saving…') : t('Save recovery key'), isDisabled: isWorking || typed.some(word => !word), onPress: () => void save()}}>
        <form className="setup-recovery-key" onSubmit={event => (event.preventDefault(), void save())}>
          <div className="setup-recovery-key__confirm" dir="ltr">
            {key.positions.map((position, index) => (
              <label key={position}>
                <span>{String(position + 1).padStart(2, '0')}</span>
                <input
                  className="kit-input"
                  aria-label={t('Recovery word {1}', position + 1)}
                  autoComplete="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  autoFocus={index === 0}
                  disabled={isWorking}
                  value={typed[index]}
                  onChange={event => (setTyped(fillWords(typed, index, event.target.value)), setProblem(undefined))}
                />
              </label>
            ))}
          </div>
          {/* Return in a field saves, as the way on does; the browser needs a submit control for that. */}
          <button type="submit" hidden />
          {problemLine}
          <Why reason={!problem && !isWorking && typed.some(word => !word) ? t('Type the three words to continue.') : undefined} />
        </form>
      </StepPage>
    );

  return (
    <StepPage
      hasMark={false}
      title={t('Save your recovery key')}
      subtitle={isEscrow ? t('Save these 12 words to make sync end-to-end encrypted. After that, only your Macs and these words can open your synced data.') : t('Your synced data is end-to-end encrypted. These 12 words are the only way to open it on a new Mac, and Aux can’t recover them for you.')}
      onBack={back}
      others={[skip]}
      wayOn={{label: t('Next'), isDisabled: !isTicked, onPress: () => (setProblem(undefined), setPhase('confirm'))}}
    >
      <div className="setup-recovery-key">
        <ol className="setup-recovery-key__words" dir="ltr" aria-label={t('Your recovery key')}>
          {key.words.map((word, index) => (
            <li key={index}>
              <span aria-hidden>{String(index + 1).padStart(2, '0')}</span>
              {word}
            </li>
          ))}
        </ol>
        <div className="setup-recovery-key__actions">
          <button type="button" className="kit-button kit-button--secondary setup-button" onClick={copyKey}>
            <Copy size={16} strokeWidth={1.75} aria-hidden />
            {t('Copy')}
          </button>
          <button type="button" className="kit-button kit-button--secondary setup-button" onClick={saveFile}>
            <Download size={16} strokeWidth={1.75} aria-hidden />
            {t('Save file')}
          </button>
        </div>
        <label className="setup-recovery-key__tick">
          <input type="checkbox" className="kit-checkbox" checked={isTicked} onChange={event => setTicked(event.target.checked)} />
          <span>{t('I’ve saved these words somewhere safe')}</span>
        </label>
        {problemLine}
        <Why reason={problem || isTicked ? undefined : t('Tick the box to continue.')} />
      </div>
      <Confirm
        isDestructive={false}
        question={
          isAskingSkip
            ? {
                title: t('Skip your recovery key?'),
                description: isEscrow
                  ? t('Until you save it, Aux’s service keeps a copy of your sync key so a new Mac can join. You can save it later in Settings › Account.')
                  : t('Without it, a new Mac can’t open your synced data, and nothing can be recovered if you lose this Mac. You can save it later in Settings › Account.'),
                action: t('Skip'),
              }
            : undefined
        }
        onAnswer={isConfirmed => (setAskingSkip(false), isConfirmed ? goOn() : undefined)}
      />
    </StepPage>
  );
}
