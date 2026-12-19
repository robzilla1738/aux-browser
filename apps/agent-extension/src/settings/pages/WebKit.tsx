import {ChevronDown, X} from 'lucide-react';
import {useEffect, useState} from 'react';
import {t} from '../../strings/t.ts';
import {call, type Env} from '../env.ts';
import {BackLink, Group, Page, Row, Section, Select, Skeleton, Switch} from '../kit/Kit.tsx';
import {FAILURE, STREAMING_SERVICES, STREAMING_TITLE, WEBKIT} from './experiments.ts';
import {siteAddress, type EngineCommand, type SiteEngine, type SiteEngineState} from './site-engine.ts';

async function engineCommand(env: Env, command: EngineCommand) {
  try {
    const result = await call<SiteEngineState>(env.prefs!, 'commitCommand', {kind: 'site-engine', ...command});
    return typeof result?.enabled === 'boolean' && result.success ? result : null;
  } catch {
    return null;
  }
}

function useWebKit(env: Env) {
  const [state, setState] = useState<SiteEngineState>();
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState(false);
  const [revision, refresh] = useState(0);

  // The site menu can change engines in another tab. Ignore late reads and
  // only poll while a first activation is in flight outside Settings.
  useEffect(() => {
    if (pending) return;
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      const result = await engineCommand(env, {operation: 'status'});
      if (!current) return;
      setFailed(!result);
      if (result) setState(result);
      if (result?.enabling) timer = setTimeout(read, 500);
    };
    const visible = () => { if (!document.hidden) refresh(value => value + 1); };
    void read();
    window.addEventListener('focus', visible);
    document.addEventListener('visibilitychange', visible);
    return () => {
      current = false;
      clearTimeout(timer);
      window.removeEventListener('focus', visible);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [env, pending, revision]);

  const change = async (command: EngineCommand) => {
    setPending(true);
    const result = await engineCommand(env, command);
    if (result) setState(result);
    else env.toaster.show({kind: 'error', title: FAILURE});
    setPending(false);
    refresh(value => value + 1);
    return !!result;
  };

  return {state, failed, busy: failed || pending || !!state?.enabling, change, retry: () => refresh(value => value + 1)};
}

type WebKitControl = ReturnType<typeof useWebKit>;

function MasterSwitch({control: {state, failed, busy, change, retry}}: {control: WebKitControl}) {
  if (failed) return <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={retry}>{t('Retry')}</button>;
  if (!state) return <Skeleton width={40} height={20} radius="10px" />;
  return <Switch label={WEBKIT.title} isOn={state.enabled} isDisabled={busy} onChange={enabled => void change({operation: enabled ? 'enable' : 'disable'})} />;
}

const warning = t('WebKit keeps separate sign-ins and site data. Playback depends on the service.');

function StreamingSites({withWarning = false}: {withWarning?: boolean}) {
  return (
    <details className="settings-webkit settings-row__description">
      <summary>{t('Streaming sites')}<ChevronDown size={14} strokeWidth={1.75} aria-hidden /></summary>
      <bdi dir="ltr">{STREAMING_SERVICES.join(', ')}</bdi>
      {withWarning ? warning : null}
    </details>
  );
}

export function WebKitRow({env}: {env: Env}) {
  const control = useWebKit(env);
  return (
    <div className="settings-row settings-row--top">
      <div className="settings-row__label">
        <span className="settings-row__title" data-settings-field={WEBKIT.title}>{WEBKIT.title}</span>
        <span className="settings-row__description">{WEBKIT.description}</span>
        <StreamingSites withWarning />
      </div>
      <div className="settings-row__control">
        <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => env.navigate('experiments/webkit', {from: 'experiments'})}>{t('Manage sites')}</button>
        <MasterSwitch control={control} />
      </div>
    </div>
  );
}

const engines = [{value: 'webkit', label: 'WebKit'}, {value: 'chromium', label: 'Chromium'}] as const;

function SiteForm({initial, control: {state, busy, change}}: {initial: string; control: WebKitControl}) {
  const [input, setInput] = useState(initial);
  const [choice, setChoice] = useState<SiteEngine>();
  const [invalid, setInvalid] = useState(false);
  const address = siteAddress(input);
  const existing = state?.rules?.find(rule => rule.site === address?.site);
  const engine = choice ?? existing?.engine ?? 'webkit';
  const activates = engine === 'webkit' && !state?.enabled;
  const disabled = busy || !state?.spaceId;
  const save = async () => {
    if (!address) return setInvalid(true);
    if (!state || disabled) return;
    if (await change({operation: 'set-rule', spaceId: state.spaceId, url: address.url, engine})) {
      setInput('');
      setChoice(undefined);
    }
  };

  return (
    <div className="settings-row settings-row--stacked settings-webkit-entry">
      <form className="settings-webkit-form" onSubmit={event => {event.preventDefault(); void save();}}>
        <input className="kit-input" dir="ltr" aria-label={t('Website domain')} placeholder={t('example.com')} inputMode="url" autoComplete="off"
          spellCheck={false} value={input} aria-invalid={invalid} aria-describedby="site-help" disabled={disabled}
          onChange={event => {setInput(event.target.value); setInvalid(false);}} />
        <Select label={t('Browser engine')} value={engine} options={engines} isDisabled={disabled} onChange={setChoice} />
        <button type="submit" className="kit-button kit-button--default"
          disabled={disabled || !input.trim() || (engine === existing?.engine && !activates)}>
          {activates ? t('Use {1}', 'WebKit') : existing ? t('Save') : t('Add')}
        </button>
      </form>
      {invalid ? (
        <span id="site-help" role="alert" className="settings-form__error">{t('Enter a website domain, such as example.com.')}</span>
      ) : (
        <span id="site-help" className="settings-row__description">{t('Site choices override automatic switching. Adding a WebKit site turns WebKit on.')}</span>
      )}
    </div>
  );
}

function SiteRules({control: {state, busy, change}}: {control: WebKitControl}) {
  if (!state?.rules) return null;
  return state.rules.toSorted((a, b) => a.site.localeCompare(b.site)).map(({site, engine}) => {
    const address = siteAddress(site);
    if (!address) return null;
    const target = {spaceId: state.spaceId, url: address.url};
    return (
      <Row key={site} title={site}>
        <Select label={site} value={engine} options={engines} isDisabled={busy}
          onChange={next => void change({operation: 'set-rule', ...target, engine: next})} />
        <button type="button" className="kit-button kit-button--ghost kit-button--icon settings-webkit-remove" disabled={busy} aria-label={t('Remove {1}', site)}
          onClick={() => void change({operation: 'remove-rule', ...target})}>
          <X size={16} strokeWidth={1.75} aria-hidden />
        </button>
      </Row>
    );
  });
}

export function WebKit({env}: {env: Env}) {
  const control = useWebKit(env);
  const {state, busy, change, failed} = control;
  const site = env.query.get('site') ?? '';
  const space = state?.spaceName || t('This Space');
  return (
    <Page title={t('Browser engine')} lead={env.query.get('from') === 'experiments' && <BackLink label={t('Back to Experiments')} onPress={() => env.navigate('experiments')} />}>
      <Section title={t('All Spaces')}>
        <Group>
          <Row title={WEBKIT.title} description={warning}>
            <MasterSwitch control={control} />
          </Row>
        </Group>
      </Section>
      <Section title={t('Websites')} action={
        <span className="settings-row__state settings-webkit-space">
          {!state && !failed ? <Skeleton width={100} height={16} /> : state?.spaceId ? <>{t('Space')} · <bdi>{space}</bdi></> : t('Unavailable')}
        </span>
      }>
        <Group>
          <SiteForm key={JSON.stringify([state?.spaceId, site])} initial={site} control={control} />
          <SiteRules control={control} />
        </Group>
        <Group>
          <div className="settings-row">
            <div className="settings-row__label">
              <span className="settings-row__title" data-settings-field={STREAMING_TITLE}>{STREAMING_TITLE}</span>
              <StreamingSites />
            </div>
            <div className="settings-row__control">
              {!state && !failed ? <Skeleton width={40} height={20} radius="10px" /> :
                <Switch label={STREAMING_TITLE} isOn={!!state?.streaming} isDisabled={busy || !state?.spaceId}
                  onChange={enabled => state && void change({operation: 'set-streaming', spaceId: state.spaceId, enabled})} />}
            </div>
          </div>
        </Group>
      </Section>
    </Page>
  );
}
