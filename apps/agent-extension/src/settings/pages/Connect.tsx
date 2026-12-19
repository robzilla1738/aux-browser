import {Check, ChevronsUpDown, KeyRound, Plus, Search, SquareTerminal} from 'lucide-react';
import {useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent} from 'react';
import {moveBetweenItems} from '../../kit/menu-keys.ts';
import type {Daemon} from '../../platform/daemon.ts';
import {Dialog, DialogError, Failed, Group, Row, Section, Select, Spinner} from '../kit/Kit.tsx';
import {messageOf, plainMessage, type Toaster} from '../toasts.ts';
import * as rules from './connect.ts';
import {addOptions, agentLine, EMPTY_OPTIONS, hasOptions, optionsOf, updateOptions, type AgentOptions, type LocalAgent} from './local-agent-form.ts';
import {toggledModel, vendorOf} from './models-page.ts';
import {matchesModel} from '../../chat/composer/models.ts';
import {t} from '../../strings/t.ts';
import {hasLogo, MarkTile, ProviderLogo} from '../../kit/ProviderLogo.tsx';
import {useMenuBounds} from '../../kit/use-menu-bounds.ts';

export type Connecting = {daemon: Daemon; toaster: Toaster};
/** The provider whose dialog is open, and whether it is already connected. */
export type Current = {providerId: string; isEdit: boolean; name?: string; driver?: string; reference?: string} | undefined;
const accountOf = async ({daemon}: Connecting) => ({accountId: (await daemon.binding()).accountId});

const Buttons = ({isSaving, action, onCancel}: {isSaving: boolean; action: string; onCancel(): void}) => (
  <>
    <button type="button" className="kit-button kit-button--secondary" disabled={isSaving} onClick={onCancel}>
      {t('Cancel')}
    </button>
    <button type="submit" className="kit-button kit-button--default" disabled={isSaving}>
      {isSaving ? <Spinner /> : null}
      {action}
    </button>
  </>
);
const Field = ({label, isRequired = true, children}: {label: string; isRequired?: boolean; children: React.ReactNode}) => (
  <label className="settings-field">
    <span>
      {label}
      {isRequired ? <b className="settings-danger"> *</b> : null}
    </span>
    {children}
  </label>
);

function KeyDialog({env, current, onClose, onSaved}: {env: Connecting; current: NonNullable<Current>; onClose(): void; onSaved(providerId: string): void}) {
  const provider = rules.keyProviderOf(current.providerId)!;
  const isCloudflare = provider.id === rules.CLOUDFLARE;
  const [providerId, setProviderId] = useState<string>(rules.isMimo(current.providerId) ? current.providerId : provider.id);
  const [form, setForm] = useState<rules.KeyForm>({key: current.reference ?? '', accountId: '', gatewayId: 'default'});
  const [error, setError] = useState('');
  const [isSaving, setSaving] = useState(false);
  const keyField = useRef<HTMLInputElement>(null);
  const submit = async () => {
    const problem = rules.keyError(providerId, form);
    setError(problem ?? '');
    if (problem) return;
    setSaving(true);
    try {
      await env.daemon.mutate('models.setCredential', {...(await accountOf(env)), providerId, credential: rules.credentialOf(providerId, form)});
      onSaved(providerId);
    } catch (failure) {
      // The provider's refusal is said here, beside the key that is still in its field.
      setError(rules.keyFailure(providerId, failure as {code?: string; message?: string}));
    }
    setSaving(false);
  };
  return (
    <Dialog title={rules.dialogTitle(provider, current.isEdit)} isOpen width={448} canDismiss={!isSaving} onClose={onClose} footer={null}>
      <form
        className="settings-form"
        onSubmit={event => {
          event.preventDefault();
          void submit();
        }}
      >
        <p className="settings-dialog__text">
          {provider.link ? (
            <>
              {t('Visit')}{' '}
              <a href={provider.link.address} target="_blank" rel="noreferrer">
                {provider.link.text}
              </a>{' '}
              {rules.dialogEnding(provider)}
              {provider.note ? ` ${provider.note}` : ''}
            </>
          ) : (
            t('Use your Cloudflare account ID and gateway name with a token authorized for AI Gateway.')
          )}
        </p>
        {rules.isMimo(provider.id) ? (
          <Field label={t('Region')}>
            <Select label={t('Region')} value={providerId} options={rules.MIMO_REGIONS} onChange={setProviderId} />
          </Field>
        ) : null}
        <Field label={isCloudflare ? t('API Token') : t('API Key')}>
          <input ref={keyField} dir="ltr" className="kit-input" type={rules.isReference(form.key) ? 'text' : 'password'} autoFocus autoComplete="off" spellCheck={false} placeholder={rules.keyPlaceholder(isCloudflare ? 'e.g. cf_...' : provider.placeholder)} value={form.key} onChange={event => setForm({...form, key: event.target.value})} />
        </Field>
        {isCloudflare ? (
          <>
            <Field label={t('Account ID')}>
              <input dir="ltr" className="kit-input" autoComplete="off" placeholder="e.g. 023e..." value={form.accountId} onChange={event => setForm({...form, accountId: event.target.value})} />
            </Field>
            <Field label={t('Gateway ID')}>
              <input dir="ltr" className="kit-input" autoComplete="off" placeholder="default" value={form.gatewayId} onChange={event => setForm({...form, gatewayId: event.target.value})} />
            </Field>
          </>
        ) : null}
        <DialogError message={error} field={keyField} />
        <div className="kit-dialog__buttons">
          <Buttons isSaving={isSaving} action={current.isEdit ? t('Update') : t('Submit')} onCancel={onClose} />
        </div>
      </form>
    </Dialog>
  );
}

function LocalServerDialog({env, server, current, onClose, onSaved}: {env: Connecting; server: rules.LocalServer; current: NonNullable<Current>; onClose(): void; onSaved(providerId: string): void}) {
  const [instanceId] = useState(() => current.isEdit ? current.providerId : `${server.preset}-${crypto.randomUUID()}`);
  const [form, setForm] = useState({name: server.name as string, baseUrl: server.baseUrl as string, apiKey: '', models: [] as string[]});
  const [found, setFound] = useState<string[] | 'loading'>();
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  const [isSaving, setSaving] = useState(false);
  /** A saved connection's fields wait for its saved values, so nothing typed meanwhile is replaced by them. */
  const [isLoaded, setLoaded] = useState(!current.isEdit);
  /** The check now wanted: one begun for an address since edited answers for a server no longer named, and is dropped. */
  const check = useRef(0);
  const picker = useId();
  const anchor = `--${picker.replace(/[^a-z0-9]/gi, '')}`;
  const detect = async () => {
    const mine = ++check.current;
    setError('');
    setFound('loading');
    try {
      const reply = (await env.daemon.mutate('models.checkLocalProviderModels', {...(await accountOf(env)), preset: server.preset, baseUrl: form.baseUrl.trim(),
        ...(current.isEdit ? {providerId: instanceId} : {}), ...(form.apiKey.trim() ? {apiKey: form.apiKey.trim()} : {})})) as {models?: (string | {id: string})[]} | (string | {id: string})[];
      if (mine === check.current) setFound((Array.isArray(reply) ? reply : (reply.models ?? [])).map(model => (typeof model === 'string' ? model : model.id)));
    } catch (error) {
      if (mine !== check.current) return;
      setFound([]);
      setError(plainMessage(error, t('Failed to detect models')));
    }
  };
  useEffect(() => {
    // Loading a saved connection is passive. Discovery starts only from Check models.
    if (current.isEdit)
      void accountOf(env)
        .then(input => env.daemon.query('models.getCustomProviderConfig', {...input, providerId: instanceId}))
        .then(saved => {
          // A saved key comes back only when it is a 1Password reference.
          const config = (saved as {providerConfig?: {name?: string; baseUrl?: string; apiKey?: string; models?: {id: string}[]}} | null)?.providerConfig;
          if (config) setForm({name: config.name ?? server.name, baseUrl: config.baseUrl ?? server.baseUrl, apiKey: config.apiKey ?? '', models: (config.models ?? []).map(model => model.id)});
        }, () => {})
        .then(() => setLoaded(true));
  }, []);
  const submit = async () => {
    if (!form.name.trim()) return setError(t('Please enter a name.'));
    if (!form.baseUrl.trim()) return setError(t('Please enter the server’s base URL.'));
    if (!form.models.length) return setError(t('Select at least one model.'));
    setError('');
    setSaving(true);
    try {
      await env.daemon.mutate('models.setCustomProvidersConfig', {
        ...(await accountOf(env)),
        providers: rules.localServerConfig(server, instanceId, form),
        allowOverwrite: false,
        ...(current.isEdit ? {replaceProviderId: instanceId} : {}),
      });
      env.toaster.show({kind: 'success', title: t('{1} connected', form.name.trim())});
      onSaved(instanceId);
    } catch (failure) {
      setError(plainMessage(failure, t('Failed to connect {1}', server.name)));
    }
    setSaving(false);
  };
  const listed = (found === 'loading' ? [] : [...new Set([...form.models, ...(found ?? [])])]).filter(model => model.toLowerCase().includes(search.trim().toLowerCase()));
  // A model the server's list leaves out (or a server that lists none) is added by its id, typed in the search field.
  const typed = rules.typedModelId(search, [...form.models, ...(found === 'loading' ? [] : found ?? [])]);
  const addTyped = () => {
    if (!typed) return;
    setForm({...form, models: [...form.models, typed]});
    setSearch('');
  };
  return (
    <Dialog title={current.isEdit ? t('Update {1}', server.name) : t('Connect with {1}', server.name)} description={t('Connect to your local {1} server.', server.name)} isOpen width={448} canDismiss={!isSaving} onClose={onClose} footer={null}>
      <form
        className="settings-form"
        onSubmit={event => {
          event.preventDefault();
          void submit();
        }}
      >
        <Field label={t('Name')}>
          <input className="kit-input" autoComplete="off" disabled={!isLoaded} value={form.name} onChange={event => setForm({...form, name: event.target.value})} />
        </Field>
        <Field label={t('Base URL')}>
          <input dir="ltr" className="kit-input" autoComplete="off" disabled={!isLoaded} value={form.baseUrl} onChange={event => (check.current++, setForm({...form, baseUrl: event.target.value}), setFound(undefined))} />
        </Field>
        <Field label={t('API Key')} isRequired={false}>
          <input dir="ltr" className="kit-input" type={rules.isReference(form.apiKey) ? 'text' : 'password'} autoComplete="off" spellCheck={false} placeholder={rules.keyPlaceholder()} disabled={!isLoaded} value={form.apiKey} onChange={event => setForm({...form, apiKey: event.target.value})} />
        </Field>
        <Field label={t('Models')}>
          <span className="settings-local-models">
            <button type="button" aria-haspopup="dialog" className="kit-button kit-button--outline settings-picker" disabled={!isLoaded} popoverTarget={picker} style={{anchorName: anchor}}>
              <span>{form.models.length ? form.models.join(', ') : t('Choose models')}</span>
              <ChevronsUpDown size={14} strokeWidth={1.75} aria-hidden />
            </button>
            <button type="button" className="kit-button kit-button--secondary" disabled={found === 'loading' || !isLoaded} onClick={() => void detect()}>
              {found === 'loading' ? <Spinner /> : null}{t('Check models')}
            </button>
          </span>
        </Field>
        <div id={picker} popover="auto" className="kit-menu settings-model-list" style={{positionAnchor: anchor, width: 320}} onKeyDown={moveBetweenItems} onBeforeToggle={event => (event.newState === 'open' && found === undefined ? void detect() : undefined)}>
          <label className="kit-menu__search-row settings-connect__search">
            <Search size={16} strokeWidth={1.75} aria-hidden />
            <input className="kit-menu__search" aria-label={t('Search or add a model ID')} placeholder={t('Search or add a model ID')} value={search} onChange={event => setSearch(event.target.value)} onKeyDown={event => (event.key === 'Enter' ? (event.preventDefault(), addTyped()) : event.key === 'ArrowDown' ? (event.preventDefault(), event.currentTarget.closest('[popover]')?.querySelector<HTMLElement>('button.kit-menu__item')?.focus()) : undefined)} />
          </label>
          <div className="kit-menu__list">
            {found === 'loading' ? (
              <p className="kit-menu__empty">{t('Loading…')}</p>
            ) : listed.length || typed ? (
              <>
                {listed.map(model => (
                  <button key={model} type="button" className="kit-menu__item" role="menuitemcheckbox" aria-checked={form.models.includes(model)} onClick={() => setForm({...form, models: form.models.includes(model) ? form.models.filter(each => each !== model) : [...form.models, model]})}>
                    <span dir="ltr">{model}</span>
                    {form.models.includes(model) ? <Check className="kit-menu__check" size={14} strokeWidth={1.75} aria-hidden /> : null}
                  </button>
                ))}
                {typed ? (
                  <button type="button" className="kit-menu__item" onClick={addTyped}>
                    <span>{t('Add “{1}”', typed)}</span>
                    <Plus className="kit-menu__check" size={14} strokeWidth={1.75} aria-hidden />
                  </button>
                ) : null}
              </>
            ) : (
              <p className="kit-menu__empty">{t('No models found. Type a model ID to add it.')}</p>
            )}
          </div>
        </div>
        <DialogError message={error} />
        <div className="kit-dialog__buttons">
          <Buttons isSaving={isSaving} action={current.isEdit ? t('Update') : t('Connect')} onCancel={onClose} />
        </div>
      </form>
    </Dialog>
  );
}

function CustomDialog({env, editing, initialName, existingProviderIds, onClose, onSaved}: {env: Connecting; editing: string | undefined; initialName?: string; existingProviderIds: readonly string[]; onClose(): void; onSaved(providerId: string): void}) {
  const autoId = useRef(editing ?? rules.nextCustomProviderId(existingProviderIds));
  const idTouched = useRef(Boolean(editing));
  const [text, setText] = useState(() => (editing ? '' : rules.customProviderTemplate(existingProviderIds)));
  const [name, setName] = useState(editing ? (initialName ?? editing) : '');
  const [error, setError] = useState('');
  const [isSaving, setSaving] = useState(false);
  const nameField = useRef<HTMLInputElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  /** A saved provider's JSON arrives before the field can be typed in, so it replaces nothing. */
  const [isLoaded, setLoaded] = useState(!editing);
  useEffect(() => void (editing ? accountOf(env).then(input => env.daemon.query('models.getCustomProviderConfig', {...input, providerId: editing})).then(saved => {
        const config = (saved as {providerConfig?: {name?: unknown}})?.providerConfig;
        if (config) {
          setText(JSON.stringify({[editing]: config}, null, 2));
          setName(typeof config.name === 'string' && config.name.trim() ? config.name : editing);
        }
      }, error => setError(messageOf(error))).then(() => setLoaded(true)) : undefined), [editing]);
  useEffect(() => {
    if (editing && isLoaded) nameField.current?.focus();
  }, [editing, isLoaded]);
  const submit = async () => {
    const parsed = rules.customProviders(text, existingProviderIds, editing);
    setError('error' in parsed ? parsed.error : '');
    if ('error' in parsed) return;
    setSaving(true);
    try {
      const input = await accountOf(env);
      // One atomic call: refuses silent overwrite on create and migrates secrets/references when renaming an edited provider.
      await env.daemon.mutate('models.setCustomProvidersConfig', {
        ...input,
        providers: parsed.providers,
        allowOverwrite: false,
        ...(editing ? {replaceProviderId: editing} : {}),
      });
      onSaved(Object.keys(parsed.providers)[0]!);
    } catch (failure) {
      // Why it was refused stays in the dialog, beside the JSON to mend.
      setError(rules.saveFailure(failure as {message?: string}) ?? t('Failed to save provider JSON'));
    }
    setSaving(false);
  };
  const formats = rules.customProviderFormats();
  const draft = rules.customProviderFormat(text);
  const lastDraft = useRef(draft);
  if (draft) lastDraft.current = draft;
  const guide = useId();
  const [isGuideOpen, setGuideOpen] = useState(false);
  const {trigger, popup} = useMenuBounds(isGuideOpen, 352, 360, 'below-end');
  const titleName = name.trim() || initialName || editing || '';
  return (
    <Dialog title={editing ? t('Update {1}', titleName) : t('Add a custom provider')} description={t('Use the API format, base URL and model IDs documented by your server.')} isOpen width={560} canDismiss={!isSaving} onClose={onClose} footer={null}>
      <form
        className="settings-form"
        onSubmit={event => {
          event.preventDefault();
          void submit();
        }}
      >
        <Field label={t('Name')} isRequired={false}>
          <input
            ref={nameField}
            className="kit-input"
            autoFocus={!editing}
            autoComplete="off"
            disabled={!isLoaded || !draft || isSaving}
            placeholder={draft ? draft.id : t('Set in JSON')}
            value={draft ? name : ''}
            onChange={event => {
              const nextName = event.target.value;
              setName(nextName);
              if (!draft) return;
              const nextId = !editing && !idTouched.current ? rules.nextCustomProviderId(existingProviderIds, nextName) : undefined;
              if (nextId) autoId.current = nextId;
              setText(draft.withName(nextName, nextId));
            }}
          />
        </Field>
        <div className="settings-provider-format">
          <div className="settings-provider-format__label">
            <span>{t('API format')}</span>
            <button ref={trigger} type="button" className="kit-button kit-button--ghost kit-button--sm" popoverTarget={guide}>
              {t('API format guide')}
            </button>
            <div ref={popup} id={guide} popover="auto" className="kit-menu settings-provider-guide" aria-label={t('API format guide')}
              role="region" tabIndex={0} onBeforeToggle={event => setGuideOpen(event.newState === 'open')}>
              <p>{t('Aux adds the request path to your base URL. Leave the API key empty if your server does not require one.')}</p>
              <dl>
                {formats.filter(format => format.endpoint).map(format => (
                  <div key={format.value}>
                    <dt>{format.label}</dt>
                    <dd><code>{format.value}</code><span aria-hidden="true"> · </span><code>{format.endpoint}</code></dd>
                    <dd>{t('Example base URL')} <code>{format.exampleBase}</code></dd>
                  </div>
                ))}
              </dl>
            </div>
          </div>
          <Select label={t('API format')} value={draft?.api} options={formats}
            placeholder={t('Set in JSON')} isDisabled={!draft || isSaving} onChange={value => {
              if (draft) setText(draft.withFormat(value, formats.find(format => format.value === value)?.exampleBase));
            }} />
        </div>
        <Field label={t('Provider JSON')}>
          <textarea
            ref={area}
            dir="ltr"
            className="kit-input settings-json"
            spellCheck={false}
            disabled={!isLoaded}
            value={text}
            onChange={event => {
              const nextText = event.target.value;
              setText(nextText);
              const nextDraft = rules.customProviderFormat(nextText);
              if (!nextDraft) return;
              const prev = lastDraft.current;
              if (!editing && nextDraft.id !== autoId.current) idTouched.current = true;
              if (nextDraft.name !== prev?.name) setName(nextDraft.name ?? '');
              else if (nextDraft.id !== prev?.id && name === prev?.id) setName(nextDraft.id);
            }}
            onKeyDown={event => {
              if (event.key !== 'Tab') return;
              event.preventDefault();
              const next = rules.indented(text, event.currentTarget.selectionStart, event.currentTarget.selectionEnd, event.shiftKey);
              setText(next.text);
              requestAnimationFrame(() => area.current?.setSelectionRange(next.start, next.end));
            }}
          />
        </Field>
        <DialogError message={error} />
        <div className="kit-dialog__buttons">
          <Buttons isSaving={isSaving} action={t('Save')} onCancel={onClose} />
        </div>
      </form>
    </Dialog>
  );
}

/** Every provider's dialog: the one for the current provider is open; clearing it closes it. */
export function ConnectDialogs({env, current, existingProviderIds = [], onClose, onSaved}: {env: Connecting; current: Current; existingProviderIds?: readonly string[]; onClose(): void; onSaved(providerId: string): void}) {
  if (!current) return null;
  const saved = (id: string) => (onSaved(id), onClose());
  const server = rules.LOCAL_SERVERS.find(each => each.preset === (current.driver ?? current.providerId));
  if (server) return <LocalServerDialog env={env} server={server} current={current} onClose={onClose} onSaved={saved} />;
  if (rules.keyProviderOf(current.providerId)) return <KeyDialog env={env} current={current} onClose={onClose} onSaved={saved} />;
  return <CustomDialog env={env} editing={current.providerId === rules.CUSTOM ? undefined : current.providerId} {...(current.name ? {initialName: current.name} : {})} existingProviderIds={existingProviderIds} onClose={onClose} onSaved={saved} />;
}

export function ConnectRow({onChoose, localAgents = []}: {onChoose(providerId: string): void; localAgents?: readonly {id: string; name: string}[]}) {
  const menu = useId();
  const anchor = `--${menu.replace(/[^a-z0-9]/gi, '')}`;
  const [isOpen, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const {trigger, popup} = useMenuBounds(isOpen, 368, 400, 'below');
  const groups = isOpen ? rules.connectGroups(search, localAgents) : [];

  useLayoutEffect(() => {
    if (!isOpen) return;
    const frame = requestAnimationFrame(() => input.current?.focus({preventScroll: true}));
    return () => cancelAnimationFrame(frame);
  }, [isOpen]);

  const handleKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape' && popup.current?.matches(':popover-open')) {
      event.preventDefault();
      event.stopPropagation();
      popup.current.hidePopover();
      trigger.current?.focus({preventScroll: true});
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const choices = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button')];
    if (!choices.length) return;
    event.preventDefault();
    const current = choices.findIndex(choice => choice === event.target);
    if (current === 0 && event.key === 'ArrowUp') {
      input.current?.focus();
      return;
    }
    const next = event.key === 'ArrowDown' ? current + 1 : (current < 0 ? choices.length : current) - 1;
    choices[Math.min(choices.length - 1, next)]?.focus();
  };

  return (
    <>
      <button type="button" ref={trigger} aria-haspopup="dialog" aria-expanded={isOpen} className="settings-row settings-row--pressable settings-connect-row" popoverTarget={menu} style={{anchorName: anchor}}>
        <span className="settings-provider__logo"><MarkTile size={28} icon={Plus} /></span>
        <span className="settings-row__label"><span className="settings-row__title">{t('Connect')}</span></span>
      </button>
      <div
        ref={popup}
        id={menu}
        popover="auto"
        className="kit-menu settings-connect"
        role="dialog"
        aria-label={t('Connect a provider')}
        style={{positionAnchor: anchor}}
        onBeforeToggle={event => {
          if (event.newState === 'open') {
            setSearch('');
            setOpen(true);
          }
        }}
        onToggle={event => {
          if (event.newState === 'closed') setOpen(false);
        }}
        onKeyDown={handleKeys}
      >
        {isOpen && <>
          <label className="kit-menu__search-row settings-connect__search">
            <Search size={16} strokeWidth={1.75} aria-hidden />
            <input ref={input} className="kit-menu__search" aria-label={t('Search providers')} placeholder={t('Search providers')} value={search} onChange={event => setSearch(event.target.value)} />
          </label>
          <div className="kit-menu__list settings-connect__list">
            {groups.map(group => {
              const usesKey = group.title === t('API keys');
              const Fallback = usesKey ? KeyRound : SquareTerminal;
              return (
                <div key={group.title} role="group" aria-label={group.title} className="settings-connect__group" data-columns={usesKey && group.items.length > 1 ? 2 : 1}>
                  <p className="kit-menu__label">{group.title}</p>
                  {group.items.map(item => (
                    <button key={item.id} type="button" className="kit-menu__item kit-menu__provider" onClick={() => {
                      if (popup.current?.matches(':popover-open')) popup.current.hidePopover();
                      onChoose(item.id);
                    }}>
                      {hasLogo(item.id) ? <ProviderLogo provider={item.id} size={20} /> : <MarkTile size={20} icon={Fallback} />}
                      <span title={item.name}>{item.name}</span>
                    </button>
                  ))}
                </div>
              );
            })}
            {!groups.length && <p className="kit-menu__empty" role="status">{t('No matching providers')}</p>}
          </div>
        </>}
      </div>
    </>
  );
}

const GATEWAYS: Record<string, {name: string; pair: string}> = {openrouter: {name: 'OpenRouter', pair: 'OpenRouter'}, 'vercel-ai-gateway': {name: 'AI Gateway', pair: 'AiGateway'}, 'cloudflare-ai-gateway': {name: 'AI Gateway', pair: 'AiGateway'}, aux: {name: 'Aux', pair: 'Aux'}};

/** A gateway's models: search, and tick the ones this provider offers. The order chosen is the order saved. */
export function GatewayPicker({env, providerId, onClose, onSaved}: {env: Connecting; providerId: string; onClose(): void; onSaved(): void}) {
  const gateway = GATEWAYS[providerId]!, gatewayInput = gateway.pair === 'AiGateway' ? {providerId} : {};
  const [search, setSearch] = useState('');
  const [found, setFound] = useState<{id: string; name?: string}[]>();
  const [chosen, setChosen] = useState<string[]>();
  const [saving, setSaving] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [loadError, setLoadError] = useState<string>();
  const [failure, setFailure] = useState('');
  useEffect(() => {
    let current = true;
    setFound(undefined);
    setLoadError(undefined);
    void accountOf(env).then(async input => {
      if (attempt && providerId !== 'aux') await env.daemon.mutate('models.refreshProvider', {...input, providerId});
      const args = {...input, ...gatewayInput};
      const [ids, models] = await Promise.all([
        env.daemon.query(`models.list${gateway.pair}ModelIds`, args),
        env.daemon.query(`models.search${gateway.pair}Models`, {...args, query: ''}),
      ]);
      if (current) { setChosen(ids as string[]); setFound(models as {id: string; name?: string}[]); }
    }).catch(error => { if (current) setLoadError(plainMessage(error, t('Could not refresh models'))); });
    return () => { current = false; };
  }, [env.daemon, providerId, attempt]);
  const setPicks = async (next: string[]) => {
    if (!chosen || saving) return;
    const saved = chosen;
    setFailure('');
    setSaving(true);
    setChosen(next);
    try {
      await env.daemon.mutate(`models.set${gateway.pair}ModelIds`, {...(await accountOf(env)), ...gatewayInput, modelIds: next});
      onSaved();
    } catch {
      setChosen(saved);
      setFailure(t('Failed to update {1} models', gateway.name));
    } finally { setSaving(false); }
  };
  const toggle = (modelId: string) => {
    const result = toggledModel(chosen ?? [], modelId);
    if ('refusal' in result) return setFailure(result.refusal);
    return setPicks(result.next);
  };
  const visible = found?.filter(model => matchesModel(search, model.id, model.name ?? model.id));
  const vendors = [...new Set(visible?.map(model => vendorOf(model.id)))];
  return (
    <Dialog
      title={t('{1} models', gateway.name)}
      isOpen
      width={360}
      onClose={onClose}
      error={failure}
      footer={<>
        {providerId !== 'aux' && chosen && <button type="button" className="kit-button kit-button--ghost" disabled={saving || !chosen.length} aria-pressed={!chosen.length} onClick={() => void setPicks([])}>{t('Use all models')}</button>}
        <button type="button" className="kit-button kit-button--secondary" onClick={onClose}>{t('Done')}</button>
      </>}
    >
      <input className="kit-input" aria-label={t('Search')} placeholder={t('Search')} value={search} onChange={event => setSearch(event.target.value)} />
      <div className="settings-gateway-list">
        {loadError ? (
          <p role="alert">{loadError} <button type="button" className="kit-button kit-button--secondary" onClick={() => setAttempt(value => value + 1)}>{t('Retry')}</button></p>
        ) : !visible || !chosen ? (
          <Spinner />
        ) : !visible.length ? (
          <p className="settings-dialog__text">{t('No models found')}</p>
        ) : (
          vendors.map(vendor => (
            <div key={vendor} role="group" aria-label={vendor}>
              {providerId === 'aux' ? null : <p>{vendor}</p>}
              {visible
                .filter(model => vendorOf(model.id) === vendor)
                .map(model => (
                  <button key={model.id} type="button" className="kit-menu__item" role="menuitemcheckbox" disabled={saving} aria-checked={chosen.includes(model.id)} onClick={() => void toggle(model.id)}>
                    <span>
                      {model.name ?? model.id}
                      {providerId === 'aux' ? null : <small>{model.id}</small>}
                    </span>
                    {chosen.includes(model.id) ? <Check size={14} strokeWidth={1.75} aria-hidden /> : null}
                  </button>
                ))}
            </div>
          ))
        )}
      </div>
    </Dialog>
  );
}

type Draft = {name: string; command: string; confirm?: string; note?: string; options?: AgentOptions};
type RegistryAgent = {id: string; name: string; version: string; description: string; website?: string; repository?: string; kind: 'binary' | 'npx' | 'uvx';
  command: string; installed: boolean; added: boolean; download?: string; package?: string; runner?: {name: string; url: string}};
type Registry = {agents: RegistryAgent[]; fetchedAt: number; offline: boolean};

/** The official ACP registry's agents that Aux has no row of its own for. Choosing one starts the same check as a command
 * typed by hand; one that isn't on this Mac says how to get it. */
function RegistryDialog({env, onClose, onChoose}: {env: Connecting; onClose(): void; onChoose(agent: RegistryAgent): void}) {
  const [registry, setRegistry] = useState<Registry>();
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    setError('');
    void accountOf(env).then(input => env.daemon.query('models.providerCliRegistry', {...input, ...(attempt ? {refresh: true} : {})}))
      .then(found => { if (current) setRegistry(found as Registry); }, problem => { if (current) setError(messageOf(problem) || t('Could not load the registry.')); });
    return () => { current = false; };
  }, [attempt]);
  const query = search.trim().toLowerCase();
  const shown = registry?.agents.filter(agent => !query || `${agent.name} ${agent.description}`.toLowerCase().includes(query));
  const link = (href: string, words: string) => <a className="kit-button kit-button--outline kit-button--sm" href={href} target="_blank" rel="noreferrer">{words}</a>;
  return (
    <Dialog title={t('ACP registry')} description={t('Agents that speak the Agent Client Protocol. Adding one asks you first, then starts it once to check it.')} isOpen width={560} onClose={onClose} error={error}
      footer={<>
        <button type="button" className="kit-button kit-button--ghost" disabled={!registry && !error} onClick={() => (setRegistry(undefined), setAttempt(value => value + 1))}>{t('Check again')}</button>
        <button type="button" className="kit-button kit-button--secondary" onClick={onClose}>{t('Done')}</button>
      </>}>
      <input className="kit-input" aria-label={t('Search agents')} placeholder={t('Search agents')} value={search} onChange={event => setSearch(event.target.value)} />
      {registry?.offline ? <p className="settings-dialog__text">{t('Showing the registry from {1}. Aux couldn’t reach it just now.', new Date(registry.fetchedAt).toLocaleDateString())}</p> : null}
      <div className="settings-registry-list">
        {!shown ? (error ? null : <Spinner />) : !shown.length ? <p className="settings-dialog__text">{t('No agents match.')}</p> : (
          <div className="settings-group" aria-label={t('ACP registry')}>
            {shown.map(agent => (
              <div className="settings-row" key={agent.id}>
                <div className="settings-row__label">
                  <span className="settings-row__title">{agent.name} <small>{agent.version}</small></span>
                  {agent.description ? <span className="settings-row__description">{agent.description}</span> : null}
                  {agent.added ? <span className="settings-row__description">{t('Added')}</span>
                    : !agent.installed ? <span className="settings-row__description">{agent.runner ? t('Needs {1}.', agent.runner.name) : t('Not on this Mac. Install it, then check again.')}</span> : null}
                </div>
                <span className="settings-buttons">
                  {agent.added ? null : agent.installed ? (
                    <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => onChoose(agent)}>{t('Add')}</button>
                  ) : agent.runner ? link(agent.runner.url, t('Get {1}', agent.runner.name)) : (agent.website ?? agent.repository) ? link((agent.website ?? agent.repository)!, t('Install guide')) : agent.download ? link(agent.download, t('Download')) : null}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </Dialog>
  );
}

/** A custom agent's optional settings: one field each, the lists one entry per line. */
function AgentOptionFields({options, isDisabled, onChange}: {options: AgentOptions; isDisabled: boolean; onChange(options: AgentOptions): void}) {
  const input = (field: 'model' | 'auth' | 'updateCommand', label: string, maxLength: number, placeholder?: string) => (
    <Field label={label} isRequired={false}>
      <input className="kit-input" maxLength={maxLength} autoComplete="off" spellCheck={false} disabled={isDisabled} placeholder={placeholder} value={options[field]} onChange={event => onChange({...options, [field]: event.target.value})} />
    </Field>
  );
  const lines = (field: 'env' | 'fullAccessArgs' | 'noToolsArgs', label: string, hint: string, placeholder: string) => (
    <Field label={label} isRequired={false}>
      <textarea className="kit-input settings-textarea settings-textarea--mono" rows={3} dir="ltr" spellCheck={false} disabled={isDisabled} placeholder={placeholder} value={options[field]} onChange={event => onChange({...options, [field]: event.target.value})} />
      <small>{hint}</small>
    </Field>
  );
  return (
    <details className="settings-agent-options" open={hasOptions(options) || undefined}>
      <summary className="kit-button kit-button--ghost kit-button--sm">{t('Advanced options')}</summary>
      <div className="settings-agent-options__fields">
        {input('model', t('Default model'), 256)}
        {lines('env', t('Environment variables'), t('One KEY=value per line.'), 'API_BASE=http://localhost:8080')}
        {lines('fullAccessArgs', t('Full access args'), t('One argument per line, added when the chat has full access.'), '--yolo')}
        {lines('noToolsArgs', t('No-tools args'), t('One argument per line, added when the chat runs without tools.'), '--no-tools')}
        {input('auth', t('Auth note'), 128, t('How this agent signs in'))}
        {input('updateCommand', t('Update command'), 512, 'npm i -g my-agent@latest')}
      </div>
    </details>
  );
}

/** Edits a custom agent in place: a cleared optional field is removed from it. */
function EditAgentDialog({env, agent, onClose, onSaved}: {env: Connecting; agent: LocalAgent; onClose(): void; onSaved(reply: unknown): void}) {
  const [name, setName] = useState(agent.name);
  const [command, setCommand] = useState(agent.command);
  const [options, setOptions] = useState(() => optionsOf(agent));
  const [error, setError] = useState('');
  const [isSaving, setSaving] = useState(false);
  const submit = async () => {
    const parsed = updateOptions(options);
    const problem = !command.trim() ? t('Enter the command that starts the agent.') : 'error' in parsed ? parsed.error : '';
    setError(problem);
    if ('error' in parsed || problem) return;
    setSaving(true);
    try {
      onSaved(await env.daemon.mutate('models.providerCliUpdateAgent', {...(await accountOf(env)), id: agent.id, name: name.trim(), command: command.trim(), ...parsed.input}));
    } catch (failure) {
      setError(messageOf(failure) || t('Could not save this agent.'));
      setSaving(false);
    }
  };
  return (
    <Dialog title={t('Edit {1}', agent.name)} isOpen width={512} canDismiss={!isSaving} onClose={onClose} footer={null}>
      <form
        className="settings-form"
        onSubmit={event => {
          event.preventDefault();
          void submit();
        }}
      >
        <Field label={t('Name')} isRequired={false}>
          <input className="kit-input" maxLength={64} autoComplete="off" spellCheck={false} value={name} onChange={event => setName(event.target.value)} />
        </Field>
        <Field label={t('Command')}>
          <input className="kit-input" maxLength={2048} dir="ltr" autoComplete="off" spellCheck={false} value={command} onChange={event => setCommand(event.target.value)} />
          <small>{t('Aux runs it directly, without a shell, so nothing in it is expanded.')}</small>
        </Field>
        <AgentOptionFields options={options} isDisabled={isSaving} onChange={setOptions} />
        <DialogError message={error} />
        <div className="kit-dialog__buttons">
          <Buttons isSaving={isSaving} action={t('Save')} onCancel={onClose} />
        </div>
      </form>
    </Dialog>
  );
}

/** Aux's own block: agents that speak the Agent Client Protocol, run from a command on this Mac. */
export function LocalAgents({env}: {env: Connecting}) {
  const {daemon} = env;
  const [agents, setAgents] = useState<LocalAgent[]>([]);
  const [found, setFound] = useState<{name: string; command: string}[]>([]);
  const [draft, setDraft] = useState<Draft>();
  const [error, setError] = useState('');
  const [isBusy, setBusy] = useState(false);
  const [isBrowsing, setBrowsing] = useState(false);
  const [editing, setEditing] = useState<LocalAgent>();
  /** The agents could not be read: the block says so, with the way to ask again, in place of an empty list. */
  const [hasFailed, setFailed] = useState(false);
  const [asked, setAsked] = useState(0);
  useEffect(() => void accountOf(env).then(input => daemon.query('models.providerCliAgents', input)).then(list => (setAgents(list as LocalAgent[]), setFailed(false)), () => setFailed(true)), [asked]);
  useEffect(() => void accountOf(env).then(input => daemon.query('models.providerCliFoundAgents', input)).then(list => setFound(list as {name: string; command: string}[]), () => {}), [agents]);
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError('');
    await work().catch(problem => setError(messageOf(problem) || t('Could not add this agent.')));
    setBusy(false);
  };
  const check = (next: Draft) => run(async () => {
    const parsed = addOptions(next.options ?? EMPTY_OPTIONS);
    if ('error' in parsed) throw new Error(parsed.error);
    setDraft({...next, confirm: ((await daemon.mutate('models.providerCliCheckAgent', {...(await accountOf(env)), command: next.command})) as {command: string}).command});
  });
  const add = () => run(async () => {
    const parsed = addOptions(draft!.options ?? EMPTY_OPTIONS);
    if ('error' in parsed) throw new Error(parsed.error);
    setAgents(((await daemon.mutate('models.providerCliAddAgent', {...(await accountOf(env)), name: draft!.name, command: draft!.command, ...parsed.input})) as {agents: LocalAgent[]}).agents);
    setDraft(undefined);
  });
  /** The reply's list where it has one; otherwise the list is read again. */
  const edited = (reply: unknown) => {
    const list = (reply as {agents?: unknown} | null)?.agents;
    if (Array.isArray(list)) setAgents(list as LocalAgent[]);
    else setAsked(count => count + 1);
    setEditing(undefined);
  };
  const remove = (id: string) => run(async () => setAgents(((await daemon.mutate('models.providerCliRemoveAgent', {...(await accountOf(env)), id})) as {agents: LocalAgent[]}).agents));
  const addButton = (onPress: () => void) => (
    <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={isBusy} onClick={onPress}>
      {t('Add')}
    </button>
  );
  return (
    <Section title={t('Custom agents')}>
      <Group>
        <Row title={t('Connected tools run on your Mac')} description={t('They use their own sign-in and usage limits, and they can reach your files outside Aux’s private folders. Aux asks first when your permission setting calls for it, but only for actions it can see.')} />
        {hasFailed ? <Failed title={t('Could not load agents.')} onRetry={() => setAsked(count => count + 1)} /> : null}
        {agents.map(agent => (
          <Row key={agent.id} title={agent.name} description={agentLine(agent)}>
            <span className="settings-buttons">
              <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={isBusy} onClick={() => setEditing(agent)}>
                {t('Edit')}
              </button>
              <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={isBusy} onClick={() => void remove(agent.id)}>
                {t('Remove')}
              </button>
            </span>
          </Row>
        ))}
        {draft ? (
          <div className="settings-row settings-row--column">
            {draft.confirm ? (
              <>
                <p className="settings-row__title">{t('Aux will run exactly this whenever you use {1}. It runs as you, and its actions ask you first.', draft.name.trim() || t('this agent'))}</p>
                <code className="settings-code-line">{draft.confirm}</code>
                <p className="settings-row__description">{t('Adding it starts it once, to check it speaks the protocol.')}</p>
                {draft.note ? <p className="settings-row__description">{draft.note}</p> : null}
              </>
            ) : (
              <>
                <Field label={t('Name')} isRequired={false}>
                  <input className="kit-input" maxLength={64} autoComplete="off" spellCheck={false} value={draft.name} onChange={event => setDraft({...draft, name: event.target.value})} />
                </Field>
                <Field label={t('Command')} isRequired={false}>
                  <input className="kit-input" placeholder="my-agent --acp" autoComplete="off" spellCheck={false} value={draft.command} onChange={event => setDraft({...draft, command: event.target.value})} />
                  <small>{t('Aux runs it directly, without a shell, so nothing in it is expanded.')}</small>
                </Field>
                <AgentOptionFields options={draft.options ?? EMPTY_OPTIONS} isDisabled={isBusy} onChange={options => setDraft({...draft, options})} />
              </>
            )}
            {error ? (
              <p className="settings-errors" role="alert">
                {error}
              </p>
            ) : null}
            <span className="settings-row--end settings-buttons">
              <button type="button" className="kit-button kit-button--ghost kit-button--sm" disabled={isBusy} onClick={() => (draft.confirm ? setDraft({name: draft.name, command: draft.command, ...(draft.options ? {options: draft.options} : {})}) : (setDraft(undefined), setError('')))}>
                {draft.confirm ? t('Back') : t('Cancel')}
              </button>
              {draft.confirm ? (
                <button type="button" className="kit-button kit-button--default kit-button--sm" disabled={isBusy} onClick={() => void add()}>
                  {isBusy ? t('Checking…') : t('Add agent')}
                </button>
              ) : (
                <button type="button" className="kit-button kit-button--default kit-button--sm" disabled={isBusy || !draft.command.trim()} onClick={() => void check(draft)}>
                  {t('Continue')}
                </button>
              )}
            </span>
          </div>
        ) : (
          <>
            {found.map(agent => (
              <Row key={agent.command} title={agent.name} description={t('Found on this Mac · {1}', agent.command)}>
                {addButton(() => void check({name: agent.name, command: agent.command}))}
              </Row>
            ))}
            <Row title={t('From the ACP registry')} description={t('Agents listed in the Agent Client Protocol’s own registry.')}>
              <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={isBusy} onClick={() => setBrowsing(true)}>
                {t('Browse')}
              </button>
            </Row>
            <Row title={t('Add a custom agent…')} description={t('Any command that speaks the Agent Client Protocol.')}>
              {addButton(() => setDraft({name: '', command: ''}))}
            </Row>
          </>
        )}
      </Group>
      {editing ? <EditAgentDialog env={env} agent={editing} onClose={() => setEditing(undefined)} onSaved={edited} /> : null}
      {isBrowsing ? (
        <RegistryDialog env={env} onClose={() => setBrowsing(false)} onChoose={agent => {
          setBrowsing(false);
          // An npx or uvx agent comes down the first time its command runs, which adding it does.
          void check({name: agent.name.slice(0, 64), command: agent.command, ...(agent.package ? {note: t('{1} downloads {2} the first time it runs.', agent.kind, agent.package)} : {})});
        }} />
      ) : null}
    </Section>
  );
}
