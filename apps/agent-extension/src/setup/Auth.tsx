import {ChevronLeft, FolderOpen} from 'lucide-react';
import {useEffect, useRef, useState} from 'react';
import {Spinner, Why} from '../settings/kit/Kit.tsx';
import {failureText} from '../chat/session/reach.ts';
import {emailProblem, matchingEmails, pastedCode, afterSignIn, afterVerifyFailure, ALREADY_SIGNED_IN_HINT, isBindable, isSameProfile, needsSetup, startRefusal, type Account, type Attempt, attemptOf, attemptQuery, canContinue, canSubmitRecovery, canVerify, CODE_LENGTH, isAttemptGone, fromKeyFile, newCodeLabel, pasted, RECOVERY_WORDS, resendLabel, resendWait, TERMS_VERSION, typedDigits, verifyRefusal, words} from './auth.ts';
import {entropyOf, recoveryKeyProblem} from '../platform/recovery-key.ts';
import type {SetupEnv} from './env.ts';
import {Orb, StepPage} from './Frame.tsx';
import {COMPLETED_KEY, keepsRecoveryStep, RECOVERY_STEP_KEY, recoveryNeed, SIGN_IN_KEY, type SyncKeyStatus} from './steps.ts';
import {t} from '../strings/t.ts';

type Failure = {message?: string; title?: string; description?: string; code?: string; appCode?: string; termsVersion?: string};
export const titleOf = (error: unknown, fallback: string) => (error as Failure).title || failureText(error, fallback);

/** Whether the page at `path` is still the one shown, for a request's answer to move only the page that sent it: Back
 * pressed while it was on its way has left it. */
function useStillShown(path: string): () => boolean {
  const shown = useRef<string | undefined>(path);
  shown.current = path;
  useEffect(() => () => void (shown.current = undefined), []);
  return () => shown.current === path;
}

/** How long the code page waits for the browser to show the sign-in the daemon has already committed. */
const BIND_WAIT_MS = 30_000;
/** After the code: the profile is bound to the account, unless it changed since the sign-in began (7). */
async function bindProfile(env: SetupEnv, attempt: Attempt, accountId: number, userId?: string) {
  let now = await env.profile?.context();
  if (!isSameProfile(attempt.profileContext, now)) throw new Error(t('Profile account changed during sign-in.'));
  if (!isBindable(now)) return;
  if (env.profile?.bind) return void await env.profile.bind(accountId);
  if (now.isRegularProfile !== true || now.isOffTheRecord !== false) throw new Error(t('Update Aux to connect this account.'));
  // Chromium watches the registry committed by verifyEmailCode and binds it itself, once any organization write under
  // way settles. Wait for its real authenticated context, rather than requiring the setter only the older page contract
  // names. The sign-in is done by then, so a slow Mac is given time; the page has no event to wait on instead.
  const profile = now, deadline = Date.now() + BIND_WAIT_MS;
  for (;;) {
    if (!isSameProfile(profile, now) || now?.profilePath !== profile.profilePath) throw new Error(t('Profile account changed during sign-in.'));
    if (now?.boundAccountId === accountId && typeof now.boundUserId === 'string' && now.boundUserId !== '' &&
        (!userId || now.boundUserId === userId) && now.hasAccountSession === true && now.accountAuthPaused === false &&
        now.isRegularProfile === true && now.isOffTheRecord === false) return;
    if (Date.now() >= deadline) break;
    await new Promise(resolve => setTimeout(resolve, 250));
    now = await env.profile?.context();
  }
  // The daemon holds the session; the browser has not shown it on this profile. Nothing here needs an update.
  throw new Error(t('Your code was accepted, but Aux hasn’t finished signing in.'));
}

/** Then where: setup's Restore when it began there; unfinished setup; a popup window closes; else the chats page. */
async function signedIn(env: SetupEnv, account: Account | undefined) {
  const isFromSetup = env.session.getItem(SIGN_IN_KEY) === '1';
  const hasUnfinishedSetup = needsSetup(account, env.storage.getItem(COMPLETED_KEY) === '1');
  const isPopup = !isFromSetup && !hasUnfinishedSetup && ((await env.isPopupWindow?.()) ?? false);
  const next = afterSignIn({isFromSetup, hasUnfinishedSetup, isPopup});
  if (next === 'close') return env.closeWindow?.();
  if (next === 'chats') return env.leave();
  if (next !== 'restore') return env.go('/onboarding/glance', undefined, 'replace');
  // Setup goes on to the recovery key, unless this account has nothing to do there; a status that can't be read yet is the
  // step's to read again.
  env.session.removeItem?.(RECOVERY_STEP_KEY);
  const status = await env.daemon.binding().then(({accountId}) => env.daemon.query('accounts.auth.syncKeyStatus', {accountId}) as Promise<SyncKeyStatus>).catch(() => undefined);
  const isKept = !status || keepsRecoveryStep(recoveryNeed(status), false);
  if (!isKept) env.session.setItem(RECOVERY_STEP_KEY, 'none');
  env.go(isKept ? '/onboarding/recovery-key' : '/onboarding/restore', undefined, 'replace');
}

function BackButton({onPress, isCodePage = false, isDisabled = false}: {onPress(): void; isCodePage?: boolean; isDisabled?: boolean}) {
  return (
    <button type="button" className={`kit-button kit-button--secondary kit-button--icon kit-button--pill setup-back${isCodePage ? ' setup-back--code' : ''}`} aria-label={t('Back')} disabled={isDisabled} onClick={onPress}>
      <ChevronLeft size={16} strokeWidth={1.75} aria-hidden />
    </button>
  );
}

/** The email field with the addresses this Mac's browsers are signed in to listed under it as it is typed. The page draws
 * the list itself: the setup window is no browser tab, so Chromium's own autofill and datalist popups never show there.
 * It opens as the person types, presses Down or clicks the field, never by itself when the page focuses the field, so it
 * covers nothing they didn't ask for. Down and Up move through it, Return or Tab takes the chosen address, Escape closes
 * it; a click takes one. */
function EmailField({value, suggestions, placeholder, label, isInvalid, onChange, onLeave}: {value: string; suggestions: readonly string[]; placeholder: string; label: string | undefined; isInvalid: boolean; onChange(value: string): void; onLeave(): void}) {
  const [isOpen, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const matches = matchingEmails(suggestions, value);
  const isShown = isOpen && matches.length > 0;
  const take = (email: string) => (onChange(email), setOpen(false));
  return (
    <span className="setup-email">
      <input dir="ltr" className="kit-input setup-input" type="email" name="email" autoComplete="email" autoFocus placeholder={placeholder} aria-label={label} value={value} aria-invalid={isInvalid}
        role="combobox" aria-autocomplete="list" aria-expanded={isShown} aria-controls="setup-email-list" aria-activedescendant={isShown ? `setup-email-${active}` : undefined}
        onMouseDown={() => setOpen(true)}
        onBlur={() => (setOpen(false), onLeave())}
        onChange={event => (onChange(event.target.value), setOpen(true), setActive(0))}
        onKeyDown={event => {
          if (event.key === 'Escape' && isShown) return (event.preventDefault(), setOpen(false));
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            if (!matches.length) return;
            event.preventDefault();
            if (!isShown) return setOpen(true);
            return setActive(at => (at + (event.key === 'ArrowDown' ? 1 : matches.length - 1)) % matches.length);
          }
          if ((event.key === 'Enter' || event.key === 'Tab') && isShown && !event.nativeEvent.isComposing) {
            if (event.key === 'Enter') event.preventDefault();
            take(matches[Math.min(active, matches.length - 1)]!);
          }
        }} />
      {isShown ? (
        <span className="setup-email__list" dir="ltr" id="setup-email-list" role="listbox" aria-label={t('Suggested addresses')}>
          {matches.map((email, at) => (
            // Pressing keeps the field's focus, so its blur doesn't close the list before the click lands.
            <span key={email} id={`setup-email-${at}`} role="option" aria-selected={at === active} className="setup-email__option" onMouseDown={event => event.preventDefault()} onMouseEnter={() => setActive(at)} onClick={() => take(email)}>
              {email}
            </span>
          ))}
        </span>
      ) : null}
    </span>
  );
}

export function SignIn({env, isSignUp, isSplash = false}: {env: SetupEnv; isSignUp: boolean; isSplash?: boolean}) {
  const [email, setEmail] = useState(env.query.get('email') ?? '');
  const [failure, setFailure] = useState('');
  const [isSending, setSending] = useState(false);
  // The addresses this Mac's browsers are signed in to, offered under the field as it is typed.
  const [suggestions, setSuggestions] = useState<string[]>([]);
  useEffect(() => void env.daemon.query('onboarding.signedInEmails', {}).then(found => setSuggestions(Array.isArray(found) ? found.filter((each): each is string => typeof each === 'string') : []), () => undefined), []);
  // A typed address is judged once the person leaves the field or presses Continue, not while they are still typing it.
  const [isChecked, setChecked] = useState(false);
  const shownProblem = failure || (isChecked ? emailProblem(email) : undefined);
  const isStillShown = useStillShown(env.path);
  const send = async () => {
    setSending(true);
    setFailure('');
    try {
      // The local account this email signs in to in this profile; the current one where the profile cannot be bound.
      const context = (await env.profile?.context()) ?? null;
      const accountId = isBindable(context) ? ((await env.daemon.mutate('accounts.auth.prepareSignIn', {email: email.trim(), profileContext: context})) as {accountId: number}).accountId : (await env.daemon.binding()).accountId;
      const started = (await env.daemon.mutate('accounts.auth.startEmailAuth', {accountId, email: email.trim(), ...(context ? {profileContext: context} : {})})) as {email: string; signInAttemptId: string};
      // Back, or the other page's link, pressed meanwhile: the code was sent, and this page has nothing more to do.
      if (!isStillShown()) return setSending(false);
      env.go(isSignUp ? '/auth/sign-up/verify-email' : '/auth/sign-in/verify', attemptQuery({accountId, email: started.email, startedAt: Date.now(), signInAttemptId: started.signInAttemptId, ...(context ? {profileContext: context} : {})}), 'replace');
    } catch (error) {
      setSending(false);
      if (!isStillShown()) return;
      // A daemon that isn't answering is said as such; a network error's raw words ("Failed to fetch") never are.
      const refusal = startRefusal({...(error as Failure), message: failureText(error, '')});
      if (refusal.kind !== 'other') {
        env.toaster.show({kind: 'error', title: refusal.title, ...(refusal.kind === 'already-signed-in' ? {description: ALREADY_SIGNED_IN_HINT} : {})});
        return env.go('/auth/sign-in', {email: email.trim()}, 'replace');
      }
      env.toaster.show({kind: 'error', title: refusal.title, ...((error as Failure).description ? {description: (error as Failure).description!} : {})});
      setFailure(refusal.title);
    }
  };
  const form = (
    <form
      className="setup-form"
      // The page checks the address itself (Chromium's own bubble would repeat it on hover).
      noValidate
      onSubmit={event => {
        event.preventDefault();
        setChecked(true);
        if (canContinue(email, isSending)) void send();
      }}
    >
      <label>
        {isSplash ? null : t('Email')}
        <EmailField value={email} suggestions={suggestions} placeholder={isSplash ? t('e.g. john@example.com') : 'john@example.com'} label={isSplash ? t('Email') : undefined} isInvalid={shownProblem !== undefined}
          onChange={value => (setEmail(value), setFailure(''))} onLeave={() => setChecked(true)} />
      </label>
      {/* Its line is always there, so the form doesn't move when an address is judged wrong. */}
      <p className="setup-error setup-error--slot" role="alert">
        {shownProblem ?? ''}
      </p>
      <button type="submit" className="kit-button kit-button--default setup-button setup-button--wide" disabled={!canContinue(email, isSending)}>
        {isSending ? <Spinner /> : null}
        {t('Continue')}
      </button>
      {isSplash ? null : (
        <button type="button" className="kit-button kit-button--ghost setup-button setup-button--wide" onClick={() => env.go(isSignUp ? '/auth/sign-in' : '/auth/sign-up')}>
          {isSignUp ? t('I already have an account') : t('I don\'t have an account')}
        </button>
      )}
    </form>
  );
  if (isSplash)
    return (
      <div className="setup-splash">
        <p className="setup-splash__brand">
          <Orb className="setup-splash__mark" />
          Aux
        </p>
        { }
        <h1>
          {t('The most intelligent')}
          <br />
          {t('AI assistant,')}
          <br />
          {t('but it’s a browser.')}
        </h1>
        <div className="setup-splash__form">{form}</div>
      </div>
    );
  return (
    <>
      {env.query.has('from') || history.length > 1 ? <BackButton onPress={() => history.back()} /> : null}
      <StepPage title={isSignUp ? t('Create your account') : t('Sign in to Aux')}>
        {form}
      </StepPage>
    </>
  );
}

export function VerifyCode({env}: {env: SetupEnv}) {
  const attempt = attemptOf(env.query);
  const [code, setCode] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [asksTwoFactor, setAsksTwoFactor] = useState(false);
  const [hasConsent, setConsent] = useState(false);
  // The terms box is asked when creating an account, or once the service says this sign-in needs it (no account yet, or
  // changed terms); an account that already agreed signs in with just its code.
  const [asksConsent, setAsksConsent] = useState(env.path.startsWith('/auth/sign-up'));
  const [termsVersion, setTermsVersion] = useState(TERMS_VERSION);
  const [failure, setFailure] = useState('');
  // A wrong code marks the boxes; a daemon that didn't answer, missing consent or a failed resend says so without marking them.
  const [isCodeWrong, setCodeWrong] = useState(false);
  const say = (text: string, isAboutCode = false) => (setFailure(text), setCodeWrong(isAboutCode));
  const [isVerifying, setVerifying] = useState(false);
  const [isResending, setResending] = useState(false);
  const isStillShown = useStillShown(env.path);
  // The account the daemon has signed in. From then on the code is spent: the way on finishes the sign-in, never sends it again.
  const [accepted, setAccepted] = useState<Account>();
  const [isGone, setGone] = useState(false);
  const [now, setNow] = useState(Date.now);
  const needsCountdown = Boolean(attempt && resendWait(attempt.startedAt, now) > 0);
  useEffect(() => {
    setNow(Date.now());
    if (!attempt || resendWait(attempt.startedAt, Date.now()) <= 0) return;
    const tick = setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (resendWait(attempt.startedAt, current) <= 0) clearInterval(tick);
    }, 1_000);
    return () => clearInterval(tick);
  }, [attempt?.startedAt, needsCountdown]);
  if (!attempt) return <StepPage title={t('Verify your email')} subtitle={t('This page was opened without a sign-in to verify.')} wayOn={{label: t('Sign in'), onPress: () => env.go('/auth/sign-in', undefined, 'replace')}} />;

  /** The daemon has signed the account in: the profile is bound and the app goes on. */
  const finish = async (account: Account) => {
    setAccepted(account);
    await bindProfile(env, attempt, account.id, account.userId);
    await signedIn(env, account);
  };
  const verify = async () => {
    if (isVerifying) return;
    const refusal = accepted ? undefined : verifyRefusal(code, hasConsent, asksConsent) ?? (asksTwoFactor && totpCode.trim().length < 6 ? t('Enter your authenticator or backup code.') : undefined);
    if (refusal) return say(refusal, code.trim().length !== CODE_LENGTH);
    setVerifying(true);
    say('');
    let account = accepted;
    try {
      if (!account) {
        const context = (await env.profile?.context()) ?? null;
        account = {id: attempt.accountId, ...((await env.daemon.mutate('accounts.auth.verifyEmailCode', {accountId: attempt.accountId, email: attempt.email, code: code.trim(), ...(asksTwoFactor && totpCode.trim() ? {totpCode: totpCode.trim()} : {}), signInAttemptId: attempt.signInAttemptId, ...(context ? {profileContext: context} : {}), ...(asksConsent && hasConsent ? {consent: {termsVersion, ageConfirmed: true}} : {})})) as Account | undefined)};
      }
      // The Keychain did not take the session: signed in for this run only, and the daemon's own words say so.
      const sessionWarning = (account as {sessionWarning?: unknown}).sessionWarning;
      if (typeof sessionWarning === 'string' && sessionWarning) env.toaster.show({kind: 'warning', title: sessionWarning});
      await finish(account);
    } catch (error) {
      const failed = error as Failure;
      if (account) say(failureText(error, t('Your code was accepted, but Aux hasn’t finished signing in.')));
      else if (isAttemptGone(failed)) {
        // No code can finish an attempt the daemon no longer holds: the page asks for a new one instead of marking this one wrong.
        setGone(true);
        setCode('');
        setTotpCode('');
        setAsksTwoFactor(false);
      } else {
        const next = afterVerifyFailure({code: failed.appCode ?? failed.code, title: failed.title || failureText(error, ''), ...(failed.termsVersion ? {termsVersion: failed.termsVersion} : {})}, termsVersion);
        say(next.message, next.isCodeWrong);
        setTermsVersion(next.termsVersion);
        if (next.asksConsent) setAsksConsent(true);
        if (next.asksTwoFactor) setAsksTwoFactor(true);
        if (next.unticks) setConsent(false);
      }
      setVerifying(false);
    }
  };
  const resend = async () => {
    setResending(true);
    setCode('');
    say('');
    try {
      const started = (await env.daemon.mutate('accounts.auth.startEmailAuth', {accountId: attempt.accountId, email: attempt.email, intent: 'resend', ...(attempt.profileContext ? {profileContext: attempt.profileContext} : {})})) as {email: string; signInAttemptId: string};
      if (isStillShown()) {
        setGone(false);
        env.go(env.path, attemptQuery({...attempt, startedAt: Date.now(), signInAttemptId: started.signInAttemptId}), 'replace');
      }
    } catch (error) {
      // As at the first step: an account that is already signed in, or exists, goes back to sign-in with the email kept.
      const refusal = startRefusal({...(error as Failure), message: failureText(error, '')});
      if (isStillShown()) {
        if (refusal.kind === 'other') say(titleOf(error, t('Could not resend verification email.')));
        else {
          env.toaster.show({kind: 'error', title: refusal.title, ...(refusal.kind === 'already-signed-in' ? {description: ALREADY_SIGNED_IN_HINT} : {})});
          env.go('/auth/sign-in', {email: attempt.email}, 'replace');
        }
      }
    }
    setResending(false);
  };
  // Once the code is accepted it is spent: the page says what is happening instead of showing used boxes and red text.
  // While the browser finishes binding the account (up to its wait), a status; if it doesn't, a plain notice and Try again.
  if (accepted) {
    const isWaiting = isVerifying || !failure;
    const generic = t('Your code was accepted, but Aux hasn’t finished signing in.');
    return (
      <StepPage
        title={isWaiting ? t('Signing you in…') : t('Aux couldn’t finish signing in')}
        subtitle={isWaiting ? t('Your code worked. Aux is connecting this Mac to {1}.', attempt.email) : t('Your code worked and your account is fine. This Mac hasn’t finished connecting to it yet. Try again in a moment.')}
        wayOn={isWaiting ? undefined : {label: t('Try again'), onPress: () => void verify()}}
      >
        {isWaiting ? (
          <span className="setup-signing" role="status" aria-label={t('Signing you in…')}>
            <Spinner />
          </span>
        ) : failure !== generic ? (
          <p className="setup-muted setup-muted--small" role="alert">
            {failure}
          </p>
        ) : null}
      </StepPage>
    );
  }
  const secondsLeft = resendWait(attempt.startedAt, now);
  const shown = isGone ? failure || t('This code can’t be used any more. Send a new one to continue.') : failure;
  return (
    <>
      {/* Not while a request is on its way: a code accepted after leaving would sign in with no page to finish it. */}
      <BackButton isCodePage isDisabled={isVerifying || isResending} onPress={() => env.go('/auth/sign-in', {email: attempt.email}, 'replace')} />
      <StepPage title={t('Verify your email')} subtitle={t('Enter the code we sent to {1}.', attempt.email)} wayOn={{label: isVerifying ? t('Verifying…') : accepted ? t('Try again') : t('Verify'), isDisabled: accepted ? isVerifying : !canVerify(code, hasConsent, isVerifying, asksConsent), onPress: () => void verify()}}>
        <form className="setup-form" onSubmit={event => (event.preventDefault(), void verify())}>
          <label className="setup-slots" dir="ltr" data-invalid={isCodeWrong}>
            <input dir="ltr" className="setup-code" name={t('Verification code')} aria-label={t('Verification code')} aria-invalid={isCodeWrong} autoFocus disabled={isGone || accepted !== undefined} inputMode="numeric" autoComplete="one-time-code" maxLength={CODE_LENGTH} value={code} onChange={event => (setCode(typedDigits(event.target.value)), say(''))}
              // A paste is read whole, before the field's six-character limit cuts it: "Your code is 282254." gives the code.
              onPaste={event => (event.preventDefault(), setCode(pastedCode(event.clipboardData.getData('text'))), say(''))} />
            <span aria-hidden>
              {Array.from({length: CODE_LENGTH}, (_, at) => (
                <span key={at} data-current={at === Math.min(code.length, CODE_LENGTH - 1)}>
                  {code[at] ?? ''}
                </span>
              ))}
            </span>
          </label>
          {asksTwoFactor ? (
            <label>
              {t('Authenticator or backup code')}
              <input dir="ltr" className="kit-input" type="text" autoComplete="one-time-code" autoFocus value={totpCode} placeholder={t('6-digit or backup code')} maxLength={32}
                onChange={event => (setTotpCode(event.target.value), say(''))} />
            </label>
          ) : null}
          {accepted ? null : (
            <button type="button" className={`kit-button ${isGone ? 'kit-button--default' : 'kit-button--ghost'} kit-button--sm`} disabled={isVerifying || isResending || secondsLeft > 0} onClick={() => void resend()}>
              {isResending ? <Spinner /> : null}
              {isGone ? newCodeLabel(secondsLeft) : resendLabel(secondsLeft)}
            </button>
          )}
          {shown ? (
            <p className="setup-error" role="alert">
              {shown}
            </p>
          ) : null}
          {asksConsent ? (<label className="setup-consent">
            <input type="checkbox" checked={hasConsent} disabled={accepted !== undefined} onChange={event => setConsent(event.target.checked)} />
            <span>
              {t('I\'m at least 13 (16 in the EU) and agree to the Aux Terms of Service and Privacy Policy.')}
              <span>
                <a href="https://withaux.com/policy/terms" target="_blank" rel="noreferrer">
                  {t('Terms of Service')}
                </a>
                <a href="https://withaux.com/policy/privacy" target="_blank" rel="noreferrer">
                  {t('Privacy Policy')}
                </a>
              </span>
            </span>
          </label>) : null}
          <Why reason={accepted || isVerifying || shown || code.trim().length !== CODE_LENGTH ? undefined : verifyRefusal(code, hasConsent, asksConsent)} />
        </form>
      </StepPage>
    </>
  );
}

/** The twelve word fields and Open a file, as one form: Return in a field, or a file holding the key, submits it. A file
 * that holds no key, or words that aren't one, say why in the line under the fields (`problem`, which its owner keeps and
 * clears as the words change). The words are held only in its owner's state: nothing stores or logs them. */
export function RecoveryWords({fields, onChange, isSubmitting, onSubmit, problem, onProblem}: {fields: string[]; onChange(fields: string[]): void; isSubmitting: boolean; onSubmit(given?: readonly string[]): void; problem?: string | undefined; onProblem(problem: string): void}) {
  const file = useRef<HTMLInputElement>(null);
  return (
    <form
      className="setup-recovery"
      onSubmit={event => (event.preventDefault(), onSubmit())}
      // Twelve fields and no submit button: the browser submits nothing on Return, so the form does what Submit does.
      onKeyDown={event => {
        if (event.key !== 'Enter' || event.nativeEvent.isComposing || (event.target as HTMLElement).tagName !== 'INPUT') return;
        event.preventDefault();
        if (canSubmitRecovery(fields, isSubmitting)) onSubmit();
      }}
    >
      <div className="setup-recovery__grid" dir="ltr">
        {fields.map((word, index) => (
          <input
            key={index}
            className="kit-input"
            aria-label={t('Word {1}', index + 1)}
            placeholder={String(index + 1).padStart(2, '0')}
            autoCapitalize="none"
            autoComplete="off"
            spellCheck={false}
            disabled={isSubmitting}
            value={word}
            onChange={event => onChange(words(event.target.value).length > 1 ? pasted(fields, index, event.target.value) : fields.map((each, at) => (at === index ? event.target.value.trim().toLowerCase() : each)))}
            onPaste={event => {
              event.preventDefault();
              onChange(pasted(fields, index, event.clipboardData.getData('text')));
            }}
          />
        ))}
      </div>
      <input ref={file} type="file" hidden accept=".txt,text/plain" onChange={async event => {
          // The key in the file fills the fields and the form is sent; a file without one says so.
          const read = fromKeyFile((await event.target.files?.[0]?.text()) ?? '');
          event.target.value = '';
          if ('problem' in read) return onProblem(read.problem);
          onChange(read.fields);
          if (read.isComplete) onSubmit(read.fields);
        }}
      />
      {problem ? (
        <p className="setup-recovery__problem" role="alert">
          {problem}
        </p>
      ) : null}
      <button type="button" className="kit-button kit-button--outline setup-recovery__open" disabled={isSubmitting} onClick={() => file.current?.click()}>
        <FolderOpen size={16} strokeWidth={1.75} aria-hidden />
        {t('Open a file')}
      </button>
    </form>
  );
}

export function Recovery({env}: {env: SetupEnv}) {
  // The words are held only in this form: nothing stores or logs them.
  const [fields, setFields] = useState<string[]>(() => Array<string>(RECOVERY_WORDS).fill(''));
  const [isSubmitting, setSubmitting] = useState(false);
  const [problem, setProblem] = useState<string>();
  const submit = async (given: readonly string[] = fields) => {
    if (isSubmitting) return;
    // The daemon takes the key's 16 bytes; words that are not a key never reach it, and the line says what to fix.
    const recoveryEntropyB64 = entropyOf(given);
    if (!recoveryEntropyB64) return setProblem(recoveryKeyProblem(given) ?? t('Could not verify your recovery key.'));
    setSubmitting(true);
    setProblem(undefined);
    try {
      await env.daemon.mutate('accounts.auth.recoverSyncKey', {accountId: (await env.daemon.binding()).accountId, recoveryEntropyB64});
      env.toaster.show({kind: 'success', title: t('Encrypted browser data recovered.')});
      return env.openInPlace('aux-settings.html#/settings/account');
    } catch (error) {
      const description = (error as Failure).description;
      setProblem([titleOf(error, t('Could not verify your recovery key.')), description].filter(Boolean).join(' '));
    }
    setSubmitting(false);
  };
  return (
    <StepPage hasMark={false} title={t('Enter your recovery key')} subtitle={t('Enter the recovery key you saved.\nFind the recovery-key .txt file you saved. Aux never has a copy of it.')} leftLink={{label: t('Use another email'), onPress: () => env.go('/auth/sign-in')}} wayOn={{label: isSubmitting ? t('Verifying…') : t('Submit'), isDisabled: !canSubmitRecovery(fields, isSubmitting), onPress: () => void submit()}}>
      <RecoveryWords fields={fields} onChange={next => (setFields(next), setProblem(undefined))} isSubmitting={isSubmitting} onSubmit={given => void submit(given)} problem={problem} onProblem={setProblem} />
    </StepPage>
  );
}
