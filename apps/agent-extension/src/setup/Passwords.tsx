import {Check, ChevronDown, ChevronUp} from 'lucide-react';
import {useEffect, useRef, useState} from 'react';
import {Spinner} from '../settings/kit/Kit.tsx';
import {StepStatus} from './StepStatus.tsx';
import {whenReachable} from '../chat/session/reach.ts';
import {t} from '../strings/t.ts';
import type {SetupEnv} from './env.ts';
import {ReturnMark, StepPage} from './Frame.tsx';
import {ManagerMark} from './ManagerMark.tsx';
import {SetupDialog} from './SetupDialog.tsx';
import {connectedToast, isInstalled, mainButton, storePage, tiles, type Connection, type Found, type Provider} from './passwords.ts';
import './passwords.css';

type Props = {env: SetupEnv; onNext(): void; onBack: (() => void) | undefined};

export function Passwords({env, onNext, onBack}: Props) {
  const [accountId, setAccountId] = useState<number>();
  const [isOpen, setOpen] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [failure, setFailure] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const {signal} = controller;
    let timer: ReturnType<typeof setTimeout>;
    setFailure(false);
    void whenReachable(() => env.daemon.binding(signal), (run, ms) => {
      if (!signal.aborted) timer = setTimeout(run, ms);
    }).then(binding => !signal.aborted && setAccountId(binding.accountId), () => !signal.aborted && setFailure(true));
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [env, attempt]);
  const open = () => (accountId === undefined ? env.toaster.show({kind: 'error', title: t('Could not continue right now.')}) : setOpen(true));
  return (
    <StepPage
      hasMark={false}
      title={t('Use your password manager')}
      subtitle={t('Aux fills sign-ins with the password manager you already use, through its browser extension.')}
      onBack={onBack}
      others={[{label: t('Skip'), tooltip: t('You can add one later from Extensions.'), onPress: onNext}]}
      wayOn={{label: t('Continue'), isDisabled: accountId === undefined, onPress: open}}
    >
      <div className="setup-column">
        {accountId === undefined ? (
          failure ? <StepStatus message={t('Could not continue right now.')} onRetry={() => setAttempt(value => value + 1)} /> : <StepStatus pending message={t('Getting your agent ready…')} />
        ) : (
          <button type="button" role="radio" aria-checked className="pwm-card" onClick={open}>
            <span>
              <span className="pwm-card__title">{t('Connect my password manager')}</span>
              <span className="pwm-card__text">{t('Choose the password manager you use with Aux.')}</span>
            </span>
            <span className="pwm-card__radio" data-on aria-hidden />
          </button>
        )}
      </div>
      {isOpen && accountId !== undefined ? <ConnectDialog env={env} accountId={accountId} onClose={() => setOpen(false)} onFinish={() => (setOpen(false), onNext())} /> : null}
    </StepPage>
  );
}

function ConnectDialog({env, accountId, onClose, onFinish}: {env: SetupEnv; accountId: number; onClose(): void; onFinish(): void}) {
  const [found, setFound] = useState<Found[]>();
  const [connections, setConnections] = useState<Connection[]>([]);
  const [selected, setSelected] = useState<Provider>();
  const [isSaving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [isOthersOpen, setOthersOpen] = useState(false);
  const others = useRef<HTMLDivElement>(null);
  const [installing, setInstalling] = useState<string>();
  const read = async () => setConnections(((await env.daemon.query('externalPasswordManagers.list', {accountId}).catch(() => [])) as Connection[]) ?? []);
  const detect = async () => {
    const profilePath = ((await env.profile?.context().catch(() => null)) as {profilePath?: string} | null)?.profilePath;
    setFound(((await env.daemon.query('onboarding.detectPasswordManagers', profilePath ? {currentProfilePath: profilePath} : {}).catch(() => [])) as Found[]) ?? []);
  };
  // Get extension adds it here and now (the press is the person's yes); its own sign-in waits until they open it after
  // setup. A browser without the call, or a failed install, opens its store page instead.
  const getExtension = async (provider: Provider) => {
    const install = env.prefs?.installWebStoreExtension as ((id: string) => Promise<unknown>) | undefined;
    if (!install) return env.open(storePage(provider));
    setInstalling(provider.id);
    try {
      await install(provider.extension);
      await detect();
      const title = provider.id === '1password' ? t('Extension installed') : t('{1} is added. Sign in to it once setup is done.', provider.name);
      env.toaster.show({kind: 'success', title});
    } catch {
      env.toaster.show({kind: 'error', title: t('Could not add {1} here. Its store page is open instead.', provider.name)});
      env.open(storePage(provider));
    } finally {
      setInstalling(undefined);
    }
  };
  useEffect(() => {
    void detect();
    void read();
    const onFocus = () => void detect();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);
  useEffect(() => {
    if (isOthersOpen) void others.current?.scrollIntoView({block: 'nearest'});
  }, [isOthersOpen]);
  const isConnected = (provider: Provider) => connections.some(connection => connection.provider === provider.id);
  const connectedCount = connections.length;
  // Connecting is the whole of it: the list comes back with the manager marked, the others folded again.
  const connect = async (provider: Provider) => {
    if (isSaving) return;
    setSaving(true);
    setFailure(undefined);
    try {
      await env.daemon.mutate('externalPasswordManagers.connect', {accountId, provider: provider.id});
      env.toaster.show({kind: 'success', title: connectedToast(provider, found ?? [])});
      await read();
      setSelected(undefined);
      setOthersOpen(false);
    } catch {
      setFailure(t('Could not save your password manager preference.'));
    } finally {
      setSaving(false);
    }
  };
  const button = mainButton(selected?.id, connectedCount);
  const press = () => (button.goes === 'connect' ? void connect(selected!) : onFinish());
  const lists = found ? tiles(found, connections.map(connection => connection.provider)) : undefined;
  const list = (providers: Provider[], ref?: typeof others) => (
    <div ref={ref} className="pwm-list" role="radiogroup" aria-label={t('Password managers')}>
      {providers.map(provider => {
        const installed = isInstalled(provider, found ?? []);
        const hasDesktopHelp = installed && provider.id === '1password';
        const installedLabel = hasDesktopHelp ? t('Extension installed') : t('Connected');
        // Connected: no longer a choice. Its line says so, and while its extension is missing the row offers it.
        if (isConnected(provider))
          return (
            <div key={provider.id} className="pwm-row" data-done>
              <ManagerMark provider={provider} size={28} />
              <span className="pwm-row__text">
                <span className="pwm-row__name">{provider.name}</span>
                <span className="pwm-row__done" data-ready={installed || undefined}>{installed ? installedLabel : t('Connected · add its extension to fill sign-ins')}</span>
                {hasDesktopHelp ? (
                  <a className="pwm-row__help" href="https://support.1password.com/additional-browsers/" target="_blank" rel="noreferrer">
                    {t('Connect to the 1Password app')}
                  </a>
                ) : null}
              </span>
              {installed ? (
                <Check className="pwm-row__check" size={16} strokeWidth={2} aria-hidden />
              ) : (
                <button type="button" className="kit-button kit-button--secondary kit-button--sm" disabled={installing !== undefined} aria-busy={installing === provider.id || undefined} onClick={() => void getExtension(provider)}>
                  {installing === provider.id ? <><Spinner /> {t('Adding…')}</> : t('Get extension')}
                </button>
              )}
            </div>
          );
        return (
          <button key={provider.id} type="button" role="radio" aria-checked={selected?.id === provider.id} className="pwm-row" disabled={isSaving} onClick={() => setSelected(provider)}>
            <ManagerMark provider={provider} size={28} />
            <span className="pwm-row__text">
              <span className="pwm-row__name">{provider.name}</span>
            </span>
            {selected?.id === provider.id ? <Check className="pwm-row__check" size={16} strokeWidth={2} aria-hidden /> : null}
          </button>
        );
      })}
    </div>
  );
  return (
    <SetupDialog
      title={t('Connect your password manager')}
      description={t('Choose which ones Aux can use for sign-ins')}
      bar={t('Connect your password manager')}
      canDismiss={!isSaving}
      onClose={onClose}
      error={failure}
      footer={
        <>
          {!connectedCount ? (
            <button type="button" className="kit-button kit-button--secondary setup-button" disabled={isSaving} onClick={onClose}>
              {t('Not now')}
            </button>
          ) : null}
          <ReturnButton label={button.label} isDisabled={button.isDisabled || isSaving} isBusy={isSaving} onPress={press} />
        </>
      }
    >
      {!lists ? (
        <Spinner />
      ) : lists.detected.length ? (
        <div className="pwm-sections">
          <h3 className="pwm-section">{t('Detected on this device')}</h3>
          {list(lists.detected)}
          <button type="button" className="pwm-disclosure" aria-expanded={isOthersOpen} onClick={() => setOthersOpen(open => !open)}>
            {t('Other password managers')}
            {isOthersOpen ? <ChevronUp size={16} strokeWidth={1.75} aria-hidden /> : <ChevronDown size={16} strokeWidth={1.75} aria-hidden />}
          </button>
          {isOthersOpen ? list(lists.others, others) : null}
        </div>
      ) : (
        <div className="pwm-sections">{list(lists.others)}</div>
      )}

    </SetupDialog>
  );
}

/** A default large button with the Return mark; Return presses it while it is enabled (a focused button presses itself). */
function ReturnButton({label, isDisabled, isBusy = false, onPress}: {label: string; isDisabled: boolean; isBusy?: boolean; onPress(): void}) {
  useEffect(() => {
    if (isDisabled) return;
    const onKey = (event: KeyboardEvent) => {
      const target = event.target;
      if (event.key !== 'Enter' || event.repeat || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey ||
          (target instanceof Element && target.closest('button, a[href]'))) return;
      event.preventDefault();
      onPress();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [isDisabled, onPress]);
  return (
    <button type="button" className="kit-button kit-button--default setup-button" disabled={isDisabled} onClick={onPress}>
      {isBusy ? <Spinner /> : null}
      {label}
      <ReturnMark />
    </button>
  );
}
