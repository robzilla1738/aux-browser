// Setup as one page: the dots and whichever step or sign-in page the address names.
// Welcome stays eager for instant /onboarding/glance paint; other steps and auth lazy-load with next-step preloading.
import {lazy, Suspense, useEffect, useState, type ComponentType} from 'react';
import type {SetupEnv} from './env.ts';
import {auxAddress} from '../platform/pages.ts';
import {StepArt} from './Art.tsx';
import {Dots, StepPage} from './Frame.tsx';
import {Toasts} from '../settings/kit/Kit.tsx';
import {COMPLETED_KEY, dottedSteps, forget, hasRestored, isWelcome, neighbour, RECOVERY_STEP_KEY, splashTarget, type SplashAccount, remember, resumeAt, SIGN_IN_KEY, stepOf, type Person, type Step} from './steps.ts';
import type {StepProps} from './Steps.tsx';
import {t} from '../strings/t.ts';

type StepsModule = typeof import('./Steps.tsx');
type AuthModule = typeof import('./Auth.tsx');
type RecoveryKeyModule = typeof import('./RecoveryKey.tsx');
type BringWorkModule = typeof import('./BringWork.tsx');

let loadedSteps: StepsModule | undefined;
let loadedAuth: AuthModule | undefined;
let loadedRecoveryKey: RecoveryKeyModule | undefined;
let loadedBringWork: BringWorkModule | undefined;
let pendingSteps: Promise<StepsModule> | undefined;
let pendingAuth: Promise<AuthModule> | undefined;
let pendingRecoveryKey: Promise<RecoveryKeyModule> | undefined;
let pendingBringWork: Promise<BringWorkModule> | undefined;

const loadSteps = () => (pendingSteps ??= import('./Steps.tsx').then(mod => (loadedSteps = mod)));
const loadAuth = () => (pendingAuth ??= import('./Auth.tsx').then(mod => (loadedAuth = mod)));
const loadRecoveryKey = () => (pendingRecoveryKey ??= import('./RecoveryKey.tsx').then(mod => (loadedRecoveryKey = mod)));
const loadBringWork = () => (pendingBringWork ??= import('./BringWork.tsx').then(mod => (loadedBringWork = mod)));

/** Preloads all lazy setup view chunks (used by tests to avoid racing Vite's dev SSR transform). */
export function preloadSetupViews(): Promise<unknown> {
  return Promise.all([loadSteps(), loadAuth(), loadRecoveryKey(), loadBringWork()]);
}

function Welcome({env}: StepProps) {
  // The page is its words and its two ways on; the tile beside it brings the Aux mark in (Art.tsx).
  return (
    <StepPage hasMark={false} isCentred title={t('Meet Aux')} subtitle={t('The browser that does the work. Ask from any tab, and Aux handles it in its own tabs while you keep browsing.')} others={[{label: t('Sign in to sync'), onPress: () => (forget(env.storage), env.session.removeItem?.(RECOVERY_STEP_KEY), env.session.setItem(SIGN_IN_KEY, '1'), env.go('/auth/sign-in'))}]} wayOn={{label: t('Continue without an account'), onPress: () => (forget(env.storage), env.session.removeItem?.(SIGN_IN_KEY), env.session.removeItem?.(RECOVERY_STEP_KEY), env.go('/onboarding/import-browser'))}} />
  );
}

const lazyStep = <K extends keyof StepsModule>(key: K) => lazy(() => loadSteps().then(mod => ({default: mod[key] as ComponentType<StepProps>})));
const LazySignIn = lazy(() => loadAuth().then(mod => ({default: mod.SignIn})));
const LazyVerifyCode = lazy(() => loadAuth().then(mod => ({default: mod.VerifyCode})));
const LazyRecovery = lazy(() => loadAuth().then(mod => ({default: mod.Recovery})));
const LazyRecoveryKey = lazy(() => loadRecoveryKey().then(mod => ({default: mod.RecoveryKey})));
const LazyBringWork = lazy(() => loadBringWork().then(mod => ({default: mod.BringWork})));
const LazyImportProgress = lazyStep('ImportProgress');

const LAZY_VIEWS: Record<Step, ComponentType<StepProps>> = {
  glance: Welcome,
  'recovery-key': LazyRecoveryKey,
  restore: lazyStep('Restore'),
  'import-browser': lazyStep('ImportBrowser'),
  'import-password': lazyStep('Passwords'),
  'make-it-yours': lazyStep('MakeItYours'),
  permissions: lazyStep('Permissions'),
  ai: lazyStep('Models'),
  'bring-work': LazyBringWork,
  support: lazyStep('Support'),
  done: lazyStep('Done'),
};

function resolvedStepView(step: Step, isProgress: boolean): ComponentType<StepProps> {
  if (isProgress) return loadedSteps?.ImportProgress ?? LazyImportProgress;
  if (step === 'glance') return Welcome;
  if (step === 'recovery-key') return loadedRecoveryKey?.RecoveryKey ?? LazyRecoveryKey;
  if (step === 'bring-work') return loadedBringWork?.BringWork ?? LazyBringWork;
  if (loadedSteps) {
    const map: Record<Exclude<Step, 'glance' | 'recovery-key' | 'bring-work'>, ComponentType<StepProps>> = {
      restore: loadedSteps.Restore,
      'import-browser': loadedSteps.ImportBrowser,
      'import-password': loadedSteps.Passwords,
      'make-it-yours': loadedSteps.MakeItYours,
      permissions: loadedSteps.Permissions,
      ai: loadedSteps.Models,
      support: loadedSteps.Support,
      done: loadedSteps.Done,
    };
    return map[step];
  }
  return LAZY_VIEWS[step];
}

function preloadStep(step: Step | undefined) {
  if (!step || step === 'glance') return;
  if (step === 'recovery-key') void loadRecoveryKey();
  else if (step === 'bring-work') void loadBringWork();
  else void loadSteps();
}

/** Each step's colour, as getaux.co gives each part of Aux one: moving in violet, passwords ember, the agent's look amber,
 * the Mac pink, the models blue, Restore aurora, the recovery key jade; Welcome and Done the icon's dusk. It lights the tile beside the step
 * (Art.tsx) and its dot; the controls stay neutral. */
const HUES: Record<Step, string> = {glance: 'dusk', 'recovery-key': 'jade', restore: 'aurora', 'import-browser': 'violet', 'import-password': 'ember', 'make-it-yours': 'amber', permissions: 'pink', ai: 'blue', 'bring-work': 'violet', support: 'pink', done: 'dusk'};

export function SetupApp({env}: {env: SetupEnv}) {
  const named = stepOf(env.path);
  const person: Person = {isSignedIn: env.session.getItem(SIGN_IN_KEY) === '1', hasRestoredData: hasRestored(env.storage), needsRecoveryKey: env.session.getItem(RECOVERY_STEP_KEY) !== 'none'};
  // The step reached is remembered, and Welcome resumes there on the next open.
  useEffect(() => {
    if (named) remember(env.storage, named.step);
  }, [named?.step]);
  // Preload the next reachable step in the background so transitions stay immediate without bloating first paint.
  useEffect(() => {
    if (!named) return;
    if (named.step === 'glance') {
      void loadAuth();
      preloadStep(neighbour('glance', person, 1));
    } else {
      preloadStep(neighbour(named.step, person, 1));
    }
  }, [named?.step, person.isSignedIn, person.hasRestoredData, person.needsRecoveryKey]);
  // The address the sign-in splash was chosen for: once the address moves on (Continue), the splash is gone with it.
  const [splashPath, setSplashPath] = useState<string>();
  // The first-run entry decides where to start (extension-surfaces.md); it draws nothing of its own.
  useEffect(() => {
    if (!env.path.startsWith('/onboarding/splash')) return;
    void (async () => {
      const {accountId} = await env.daemon.binding();
      const read = () => env.daemon.query('accounts.get', {accountId}) as Promise<SplashAccount | null>;
      let account = await read().catch(() => null);
      if (account?.mode === 'cloud' && account.authStatus !== 'paused' && account.onboardingCompletedAt === undefined) account = await env.daemon.query('accounts.auth.me', {accountId}).then(read, () => account);
      const profileIndex = ((await env.profile?.context().catch(() => null)) as {profileIndex?: number} | null)?.profileIndex;
      const target = splashTarget(account, profileIndex, env.storage.getItem(COMPLETED_KEY) === '1');
      if (target === 'chats') env.openInPlace(auxAddress(`/u/${accountId}/tasks`));
      else if (target === 'sign-in-splash') setSplashPath(env.path);
      else env.go(target, undefined, 'replace');
    })().catch(() => env.go('/onboarding/glance', undefined, 'replace'));
  }, [env.path]);
  useEffect(() => {
    if (env.path.startsWith('/onboarding/splash')) return;
    const resumed = isWelcome(env.path) && env.query.get('resume') !== '0' ? resumeAt(env.storage) : undefined;
    if (resumed) env.go(`/onboarding/${resumed}`, undefined, 'replace');
    // A bare page starts at Welcome, as today's does; only an address naming Welcome resumes at the step reached.
    else if (!named && !env.path.startsWith('/auth/')) env.go('/onboarding/glance', {resume: '0'}, 'replace');
  }, [env.path]);

  const SignInView = loadedAuth?.SignIn ?? LazySignIn;
  const VerifyCodeView = loadedAuth?.VerifyCode ?? LazyVerifyCode;
  const RecoveryView = loadedAuth?.Recovery ?? LazyRecovery;
  const auth = splashPath === env.path ? <SignInView env={env} isSignUp={false} isSplash /> : env.path.startsWith('/auth/recovery') ? <RecoveryView env={env} /> : env.path.includes('/verify') ? <VerifyCodeView env={env} /> : env.path.startsWith('/auth/sign-up') ? <SignInView env={env} isSignUp /> : env.path.startsWith('/auth/') ? <SignInView env={env} isSignUp={false} /> : undefined;
  if (auth || !named)
    return (
      <div className="setup" data-auth={auth ? '' : undefined}>
        <Suspense fallback={null}>{auth}</Suspense>
        <Toasts toaster={env.toaster} />
      </div>
    );
  const to = (direction: 1 | -1) => neighbour(named.step, person, direction);
  const View = resolvedStepView(named.step, named.isProgress);
  const goNext = () => {
    // Restore records its result when Continue is pressed, after this parent rendered.
    const next = neighbour(named.step, {...person, hasRestoredData: hasRestored(env.storage), needsRecoveryKey: env.session.getItem(RECOVERY_STEP_KEY) !== 'none'}, 1);
    return next ? env.go(`/onboarding/${next}`) : env.leave();
  };
  const back = to(-1);
  return (
    <div className="setup" data-step={named.step} data-art-hue={HUES[named.step]}>
      {named.step === 'done' ? null : <Dots steps={dottedSteps(person, named.step)} current={named.step} />}
      <Suspense fallback={null}>
        <View key={env.path} env={env} onNext={goNext} onBack={back ? () => env.go(`/onboarding/${back}`, back === 'glance' ? {resume: '0'} : undefined) : undefined} />
      </Suspense>
      <StepArt step={named.step} />
      <Toasts toaster={env.toaster} />
    </div>
  );
}
