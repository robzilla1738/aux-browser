import {ArrowDown, ArrowUp, Box, ChevronRight, History, Copy, Pencil, RefreshCw, Trash2, Unlink, X} from 'lucide-react';
import {useEffect, useRef, useState, type ReactNode} from 'react';
import {useSlice, type Env} from '../env.ts';
import {changedFields} from '../daemon-settings.ts';
import {Confirm, Failed, Group, Page, Row, RowMenu, Section, Select, Skeleton, Spinner, Switch} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';
import {ConnectDialogs, ConnectRow, GatewayPicker, LocalAgents, type Current} from './Connect.tsx';
import {ClaudeLogins} from './ClaudeLogins.tsx';
import {CodexLogins} from './CodexLogins.tsx';
import * as rules from './models-page.ts';
import {ProviderLogo} from '../../kit/ProviderLogo.tsx';
import type {Available, Choice, Compaction, Credential, Usage} from './models-page.ts';
import {t} from '../../strings/t.ts';
import {SUBSCRIPTION_PROVIDERS} from '../../chat/composer/context-meter.ts';
import {THINKING_WORDS} from '../../chat/composer/models.ts';
import {ModelSelect} from './ModelSelect.tsx';
import {ProviderModels} from './ProviderModels.tsx';
import {openContinueInAux, toolOfProvider} from '../../continue/native-sessions.ts';
import {ModelUsage} from './ModelUsage.tsx';
import type {DraftWriter} from '../../chat/code/code.ts';
import {DaemonError} from '../../platform/daemon.ts';

const accountOf = async (env: Env) => ({accountId: (await env.daemon.binding()).accountId});

/** How one provider's check ended: its models read, its catalog not reachable, or the check failed (with why). */
type Checked = {name: string; outcome: 'checked' | 'unavailable' | 'failed'; error?: unknown};
/** Each refreshable row's own check, by provider, for Refresh all to run them together. */
type Refreshers = Map<string, () => Promise<Checked | undefined>>;

function ProviderRow({env, provider, cliRow, refreshers, onChanged, onBrowse, onEdit, onSetModels, onFindSessions}: {env: Env; provider: Credential; cliRow?: rules.CliRow; refreshers: Refreshers; onChanged(): void; onBrowse(): void; onEdit(): void; onSetModels(): void; onFindSessions(): void}) {
  const {daemon, toaster} = env;
  const [usage, setUsage] = useState<Usage>();
  const [checkedAt, setCheckedAt] = useState<number>();
  const [now, setNow] = useState(Date.now);
  const [isAsking, setAsking] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  // Only the plans the daemon reads usage for: a local CLI's plan is a subscription too, and asking for it is refused.
  useEffect(() => void (provider.type === 'subscription' && SUBSCRIPTION_PROVIDERS.includes(provider.id) ? accountOf(env).then(input => daemon.query('models.getSubscriptionUsage', {...input, providerId: provider.id})).then(reply => setUsage(reply as Usage), () => {}) : undefined), [provider.id]);
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(tick);
  }, []);
  /** Checks the provider again. Alone it re-reads the page and says how it went; under Refresh all (`isQuiet`) it only
   * answers how it went, and Refresh all re-reads and says so once for every row. */
  const check = async (isQuiet: boolean): Promise<Checked | undefined> => {
    if (refreshing) return undefined;
    setRefreshing(true);
    try {
      const result = await daemon.mutate('models.refreshProvider', {...(await accountOf(env)), providerId: provider.id}) as {checkedAt?: number; row?: rules.CliRow} | undefined;
      setCheckedAt(result?.checkedAt ?? Date.now());
      setNow(Date.now());
      if (!isQuiet) onChanged();
      return {name: provider.name, outcome: result?.row?.modelCatalogUnavailable ? 'unavailable' : 'checked'};
    } catch (error) {
      return {name: provider.name, outcome: 'failed', error};
    } finally {
      setRefreshing(false);
    }
  };
  const refresh = async () => {
    const checked = await check(false);
    if (!checked) return;
    if (checked.outcome === 'failed') toaster.show({kind: 'error', title: t('Could not refresh models'), description: messageOf(checked.error)});
    else if (checked.outcome === 'unavailable') toaster.show({kind: 'warning', title: t('Could not refresh models')});
    else toaster.show({kind: 'success', title: t('Checked {1} models', provider.name)});
  };
  // Kept current each draw, so Refresh all reaches this row's check as it is now (a row already checking is skipped).
  useEffect(() => {
    if (!rules.canRefresh(provider)) return;
    refreshers.set(provider.id, () => check(true));
    return () => void refreshers.delete(provider.id);
  });
  const remove = rules.removal(provider);
  const needsUpdate = cliRow?.compatibility?.status === 'broken' || cliRow?.compatibility?.status === 'unsupported';
  const update = needsUpdate ? cliRow.actions?.find(action => action.label === 'Copy update command')?.command : undefined;
  const menu = [...(update ? [{label: t('Copy update command'), icon: <Copy size={16} strokeWidth={1.75} aria-hidden />, onPress: () => void env.copy(update).then(() => toaster.show({kind: 'success', title: t('Copied')}), error => toaster.show({kind: 'error', title: messageOf(error) || t('Could not copy')}))}] : []), ...rules.providerActions(provider).flatMap(action =>
    action === 'set-models'
      ? [{label: t('Set models'), icon: <Box size={16} strokeWidth={1.75} aria-hidden />, onPress: onSetModels}]
      : action === 'find-sessions'
        ? [{label: t('Continue in Aux…'), icon: <History size={16} strokeWidth={1.75} aria-hidden />, onPress: onFindSessions}]
      : action === 'edit'
        ? [{label: t('Edit'), icon: <Pencil size={16} strokeWidth={1.75} aria-hidden />, onPress: onEdit}]
        : action === 'reauthenticate'
          ? []
          : [{label: action === 'delete' ? t('Delete') : t('Disconnect'), icon: action === 'delete' ? <Trash2 size={16} strokeWidth={1.75} aria-hidden /> : <Unlink size={16} strokeWidth={1.75} aria-hidden />, isDestructive: true, onPress: () => setAsking(true)}],
  )];
  const label = rules.refreshLabel(checkedAt ?? provider.checkedAt, Math.max(now, Date.now()));
  return (
    <div className="settings-row settings-provider">
      <span className="settings-provider__logo"><ProviderLogo provider={provider.id} size={28} /></span>
      <div className="settings-row__label">
        <button type="button" className="settings-row__title settings-provider__browse" aria-label={t('{1} models', provider.name)} onClick={onBrowse}>
          {provider.name}<ChevronRight size={14} aria-hidden />
        </button>
        <span className="settings-row__description" role="status">{refreshing ? t('Checking models…') : rules.providerFacts(provider, cliRow?.version).join(' · ')}</span>
        {needsUpdate && cliRow?.message ? <span className="settings-row__description settings-danger">{cliRow.message}</span> : null}
      </div>
      <span className="settings-buttons">
        {rules.usageSummary(usage) ? (
          <span className="kit-badge" aria-label={t('Subscription usage')} title={rules.usageLines(usage).map(line => `${line.label} … ${line.text}`).join('\n')}>
            {rules.usageSummary(usage)}
          </span>
        ) : null}
        {rules.canRefresh(provider) ? (
          <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" aria-label={label} title={label} disabled={refreshing} aria-busy={refreshing} onClick={() => void refresh()}>
            {refreshing ? <Spinner /> : <RefreshCw size={14} strokeWidth={1.75} aria-hidden />}
          </button>
        ) : null}
        <RowMenu label={t('Provider options')} actions={menu} />
      </span>
      <Confirm
        question={isAsking ? {title: remove.title, description: rules.REMOVAL_DESCRIPTION, action: remove.action} : undefined}
        onAnswer={isConfirmed => {
          setAsking(false);
          if (!isConfirmed) return;
          void accountOf(env)
            .then(input => daemon.mutate(remove.procedure, {...input, providerId: provider.id}))
            .then(onChanged, error => toaster.show({kind: 'error', title: remove.failure, description: messageOf(error)}));
        }}
      />
    </div>
  );
}

/** A field that commits on Enter or when focus leaves; Escape restores what was saved; text that cannot be read is not saved. */
function LimitField({label, saved, unit, isDisabled, read, onCommit}: {label: string; saved: string; unit: string; isDisabled: boolean; read(typed: string): number | undefined; onCommit(value: number): void}) {
  const [typed, setTyped] = useState(saved);
  useEffect(() => void setTyped(saved), [saved]);
  const isInvalid = typed !== saved && read(typed) === undefined;
  const commit = () => {
    const value = read(typed);
    if (value === undefined || typed === saved) return;
    onCommit(value);
  };
  return (
    <span className="settings-limit" data-unit={unit}>
      <input className="kit-input" aria-label={label} aria-invalid={isInvalid} disabled={isDisabled} value={typed} onChange={event => setTyped(event.target.value)} onBlur={commit} onKeyDown={event => (event.key === 'Enter' && !event.nativeEvent.isComposing ? commit() : event.key === 'Escape' ? setTyped(saved) : undefined)} />
      <span aria-hidden>{unit}</span>
    </span>
  );
}

/** What the page last read, by account: on a return it shows this at once and reads again behind it. */
type Read = {providers?: Credential[]; cliRows?: Record<string, rules.CliRow>; available?: Available[]; images?: Available[]};
const lastRead = new Map<string, Read>();

/** A provider's row before the providers are known: its logo, name and line, at the row's own height. */
function ProviderSkeleton({isFirst}: {isFirst: boolean}) {
  return (
    <div className="settings-row settings-provider" {...(isFirst ? {role: 'status', 'aria-label': t('Loading…')} : {'aria-hidden': true})}>
      <span className="settings-provider__logo"><Skeleton width={28} height={28} radius="23%" /></span>
      <div className="settings-row__label settings-row__label--skeleton">
        <Skeleton width={112} height={14} />
        <Skeleton width={176} height={10} />
      </div>
    </div>
  );
}

/** A model row's control while its list is on the way, and when it did not come: the select's own box, then Retry. */
function ModelControl({isLoading, hasFailed, onRetry, children}: {isLoading: boolean; hasFailed: boolean; onRetry(): void; children: ReactNode}) {
  if (hasFailed) return <button type="button" className="kit-button kit-button--outline" onClick={onRetry}>{t('Retry')}</button>;
  return isLoading ? <Skeleton width={148} height={32} radius="var(--aux-radius-lg)" /> : children;
}

type FallbackModel = {provider: string; modelId: string};
/** `sessions.getModelFallbacks`: whether a chat moves to a backup model when its provider is rate limited or down, and to which. */
type Fallbacks = {enabled: boolean; minSwitchResetMs?: number; defaultChain: FallbackModel[]; chains: Record<string, FallbackModel[]>};

/** A daemon from before model fallbacks has no such procedure: the section is left out there. */
const isMissingProcedure = (error: unknown) => error instanceof DaemonError && error.code === 'NOT_FOUND' && /No procedure found/i.test(error.message);

/** Model fallbacks: the switch, and the default chain of backup models in the order they are tried. */
function ModelFallbacks({env, available, cliRows}: {env: Env; available: readonly Available[]; cliRows: Record<string, rules.CliRow>}) {
  const [config, setConfig] = useState<Fallbacks | 'missing' | 'failed'>();
  const [asked, setAsked] = useState(0);
  const [isSaving, setSaving] = useState(false);
  useEffect(() => {
    let current = true;
    void accountOf(env).then(input => env.daemon.query('sessions.getModelFallbacks', input)).then(
      reply => void (current && setConfig(reply && typeof reply === 'object' && typeof (reply as Partial<Fallbacks>).enabled === 'boolean' ? (reply as Fallbacks) : 'missing')),
      error => void (current && setConfig(isMissingProcedure(error) ? 'missing' : 'failed')),
    );
    return () => { current = false; };
  }, [env.daemon, env.accountId, asked]);
  if (config === undefined || config === 'missing') return null;
  const save = async (patch: Partial<Pick<Fallbacks, 'enabled' | 'defaultChain'>>) => {
    setSaving(true);
    try {
      setConfig(await env.daemon.mutate('sessions.setModelFallbacks', {...(await accountOf(env)), ...patch}) as Fallbacks);
    } catch (error) {
      env.toaster.show({kind: 'error', title: t('Could not save model fallbacks'), description: messageOf(error)});
    } finally {
      setSaving(false);
    }
  };
  if (config === 'failed') return (
    <Section title={t('Model fallbacks')}>
      <Group>
        <Row title={t('Automatic model fallback')} description={t('Could not load model fallbacks.')}>
          <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => setAsked(count => count + 1)}>{t('Retry')}</button>
        </Row>
      </Group>
    </Section>
  );
  const chain = config.defaultChain ?? [];
  const options = rules.modelOptions(available);
  const nameOf = (model: FallbackModel) => options.find(option => option.value === rules.keyOf(model))?.label;
  const moved = (from: number, to: number) => {
    const next = [...chain];
    next.splice(to, 0, ...next.splice(from, 1));
    return next;
  };
  const addable = options.filter(option => (!option.model || !cliRows[option.model.provider]) && !chain.some(model => rules.keyOf(model) === option.value));
  return (
    <Section title={t('Model fallbacks')}>
      <Group>
        <Row title={t('Automatic model fallback')} description={t('Switch between API models during rate limits or outages. CLI chats stay on their CLI, and Aux skips CLI backups.')}>
          <Switch label={t('Automatic model fallback')} isOn={config.enabled} isDisabled={isSaving} onChange={enabled => void save({enabled})} />
        </Row>
        {config.enabled ? (
          <>
            {chain.map((model, index) => {
              const name = nameOf(model);
              return (
                <Row key={rules.keyOf(model)} title={name ?? rules.keyOf(model)} description={cliRows[model.provider] ? t('Skipped because this model uses a CLI.') : name ? t('Backup {1}', index + 1) : t('Model unavailable — connect its provider to use it')}>
                  <span className="settings-buttons">
                    <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" aria-label={t('Move {1} up', name ?? model.modelId)} disabled={isSaving || index === 0} onClick={() => void save({defaultChain: moved(index, index - 1)})}>
                      <ArrowUp size={16} strokeWidth={1.75} aria-hidden />
                    </button>
                    <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" aria-label={t('Move {1} down', name ?? model.modelId)} disabled={isSaving || index === chain.length - 1} onClick={() => void save({defaultChain: moved(index, index + 1)})}>
                      <ArrowDown size={16} strokeWidth={1.75} aria-hidden />
                    </button>
                    <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" aria-label={t('Remove {1}', name ?? model.modelId)} disabled={isSaving} onClick={() => void save({defaultChain: chain.filter((_, at) => at !== index)})}>
                      <X size={16} strokeWidth={1.75} aria-hidden />
                    </button>
                  </span>
                </Row>
              );
            })}
            <Row title={chain.length ? t('Add a backup model') : t('Default fallback chain')} description={chain.length ? undefined : t('Backup models are tried in order.')}>
              <ModelSelect label={t('Add a backup model')} value={undefined} placeholder={t('Choose a model')} isDisabled={isSaving || !addable.length} options={addable} onChange={key => void save({defaultChain: [...chain, rules.choiceOf(key)]})} />
            </Row>
          </>
        ) : null}
      </Group>
    </Section>
  );
}

export function Models({env}: {env: Env}) {
  const {daemon} = env;
  const settings = useSlice(env.settings.settings) ?? {};
  const known = lastRead.get(env.accountId) ?? {};
  // Each of the page's four reads fills its own part as it answers: none waits on another, and the page is laid out
  // before any of them (it used to wait for all four behind one promise and show its title alone meanwhile).
  const [providers, setProviders] = useState<Credential[] | undefined>(known.providers);
  const [providersFailed, setProvidersFailed] = useState(false);
  const [cliRows, setCliRows] = useState<Record<string, rules.CliRow>>(known.cliRows ?? {});
  const [listed, setListed] = useState<Available[] | undefined>(known.available);
  const [modelsFailed, setModelsFailed] = useState(false);
  const [imagesListed, setImagesListed] = useState<Available[] | undefined>(known.images);
  const [imagesFailed, setImagesFailed] = useState(false);
  const available = listed ?? [], images = imagesListed ?? [];
  const [asked, setAsked] = useState(0);
  const [connecting, setConnecting] = useState<Current>();
  const [browse, setBrowse] = useState<Credential>();
  const [gateway, setGateway] = useState<string>();
  const [isTestingWriter, setTestingWriter] = useState(false);
  const refreshers = useRef<Refreshers>(new Map()).current;
  const [isRefreshingAll, setRefreshingAll] = useState(false);
  useEffect(() => {
    const reload = () => setAsked(count => count + 1);
    return env.subscribe?.(['models:inventory-changed'], reload, reload);
  }, [env.subscribe, env.accountId]);
  useEffect(() => {
    let current = true;
    const account = accountOf(env);
    const keep = (part: Read) => lastRead.set(env.accountId, {...lastRead.get(env.accountId), ...part});
    /** One read on its own: its answer fills its part; a failure is said in that part and leaves the others alone. */
    const read = (procedure: string, onAnswer: (reply: unknown) => void, onFailure: () => void) =>
      void account.then(input => daemon.query(procedure, input)).then(reply => { if (current) onAnswer(reply); }, () => { if (current) onFailure(); });
    read('models.listSettingsInventory', inventory => {
      const rows = rules.providersOf((inventory as rules.Inventory | undefined) ?? {});
      keep({providers: rows});
      setProviders(rows);
      setProvidersFailed(false);
    }, () => setProvidersFailed(true));
    // A CLI's version and notes dress its provider's row; the rows do not wait for them.
    read('models.providerCliStatus', status => {
      const rows = rules.cliRowsOf((status as rules.CliStatus | undefined) ?? {});
      keep({cliRows: rows});
      setCliRows(rows);
    }, () => {});
    read('models.listAvailable', models => {
      setModelsFailed(!Array.isArray(models));
      if (!Array.isArray(models)) return;
      keep({available: models as Available[]});
      setListed(models as Available[]);
    }, () => setModelsFailed(true));
    read('models.listAvailableImages', models => {
      setImagesFailed(!Array.isArray(models));
      if (!Array.isArray(models)) return;
      keep({images: models as Available[]});
      setImagesListed(models as Available[]);
    }, () => setImagesFailed(true));
    return () => { current = false; };
  }, [asked, daemon, env.accountId]);
  const reread = () => (setAsked(count => count + 1), void env.settings.load().catch(() => {}));
  /** Every refreshable provider checked at once, each row showing its own progress; one re-read and one toast after. */
  const refreshAll = async () => {
    if (isRefreshingAll) return;
    setRefreshingAll(true);
    try {
      const checked = (await Promise.all([...refreshers.values()].map(check => check()))).filter(each => each !== undefined);
      reread();
      const missed = checked.filter(each => each.outcome !== 'checked').map(each => each.name);
      if (!checked.length) return;
      if (missed.length) env.toaster.show({kind: missed.length === checked.length ? 'error' : 'warning', title: t('Could not refresh models for {1}', new Intl.ListFormat(undefined, {type: 'conjunction'}).format(missed))});
      else env.toaster.show({kind: 'success', title: t('Checked models for every provider')});
    } finally {
      setRefreshingAll(false);
    }
  };
  const canRefreshAll = (providers ?? []).some(rules.canRefresh);
  const disconnectedClis = Object.entries(cliRows).flatMap(([id, row]) => row.off && row.version ? [{id, name: row.product ?? id}] : []);
  const connect = (providerId: string) => {
    if (!cliRows[providerId]?.off) return setConnecting({providerId, isEdit: false});
    void accountOf(env).then(input => daemon.mutate('models.providerCliTurnOn', {...input, providerId})).then(reread, error => env.toaster.show({kind: 'error', title: t('Could not connect to {1}', cliRows[providerId]?.product ?? providerId), description: messageOf(error)}));
  };
  const save = (key: string, value: unknown) => void env.settings.set(key, value);
  // Compaction's fields are written alone; its controls wait for each write, as two limits share one map.
  const isSavingCompaction = useSlice(env.settings.pending).has('compaction');
  const saveCompaction = (next: Compaction) => void env.settings.patch('compaction', changedFields(compaction, next));
  const defaultModel = rules.shownChoice(settings.defaultModel as Choice | undefined, available);
  const effort = rules.effortOf(defaultModel, available);
  const writer = settings.codeWritingModel as Pick<Choice, 'provider' | 'modelId' | 'thinkingLevel'> | null | undefined;
  const writerEffort = rules.writerEffortOf(writer ?? undefined, available);
  const testWriter = async () => {
    if (!writer || isTestingWriter) return;
    setTestingWriter(true);
    try {
      const {model} = await daemon.mutate('code.testWritingModel', await accountOf(env)) as {model: DraftWriter};
      env.toaster.show({kind: 'success', title: t('{1} is ready for Git drafts.', model.name ?? model.modelId)});
    } catch (error) {
      env.toaster.show({kind: 'error', title: messageOf(error) || t('The Git writing model could not respond.')});
    } finally { setTestingWriter(false); }
  };
  const hasImageModels = images.length > 0;
  const imageModel = settings.imageGenerationModel as Choice | null | undefined;
  const compaction = (settings.compaction as Compaction | undefined) ?? {};
  const limits = Object.entries(compaction.modelThresholdTokens ?? {});
  const nameOf = (key: string) => rules.modelOptions(available).find(option => option.value === key)?.label;
  const withoutLimit = available.map(model => ({key: rules.keyOf({provider: model.provider, modelId: model.id}), name: model.name, contextWindow: model.contextWindow})).filter(model => model.contextWindow && !limits.some(([key]) => key === model.key));
  // Model usage is a view of its own in this page, at its own address, so Back and the browser's back both return here.
  if (env.query.get('view') === 'usage') return <ModelUsage env={env} available={available} onBack={() => env.navigate('model')} />;
  return (
    <Page title={t('Models')}>
      <Section title={t('Providers')} action={canRefreshAll ? (
        <button type="button" className="kit-button kit-button--ghost kit-button--sm settings-refresh-all" aria-label={t('Refresh all')} title={t('Refresh all')} disabled={isRefreshingAll} aria-busy={isRefreshingAll} onClick={() => void refreshAll()}>
          {isRefreshingAll ? <Spinner /> : <RefreshCw size={14} strokeWidth={1.75} aria-hidden />}{t('All')}
        </button>
      ) : undefined}>
        <Group>
          {/* Known rows stay while they are read again; before the first answer, rows of their size; a first read that
              failed says so here, with the way to ask again, and Connect stays under it. */}
          {!providers ? (providersFailed ? <Failed title={t('Could not load providers.')} onRetry={reread} /> : [0, 1].map(row => <ProviderSkeleton key={row} isFirst={row === 0} />)) : null}
          {(providers ?? []).map(provider => (
            <ProviderRow key={provider.id} env={env} provider={provider} cliRow={cliRows[provider.id]} refreshers={refreshers} onChanged={reread} onBrowse={() => setBrowse(provider)} onEdit={() => setConnecting({providerId: provider.id, isEdit: true, name: provider.name, driver: provider.driver, ...(provider.reference ? {reference: provider.reference} : {})})} onSetModels={() => setGateway(provider.id)} onFindSessions={() => openContinueInAux(toolOfProvider(provider.id) ? {tool: toolOfProvider(provider.id)!} : {})} />
          ))}
          <ConnectRow onChoose={connect} localAgents={disconnectedClis} />
        </Group>
      </Section>
      {/* Shown while Claude Code is a provider here: its logins and the one new chats use. */}
      {providers?.some(provider => provider.id === 'claude-code') ? <ClaudeLogins env={env} /> : null}
      {cliRows['openai-codex']?.state && cliRows['openai-codex'].state !== 'not-installed' ? <CodexLogins env={env} onChanged={reread} /> : null}
      <LocalAgents env={env} />
      <Section title={t('Models')}>
        <Group>
          <Row title={t('Model usage')} description={t('See tokens, costs and subscription limits by Project and provider.')}>
            <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => env.navigate('model', {view: 'usage'})}>{t('View usage')}</button>
          </Row>
          <Row title={t('Default model')} description={modelsFailed && !listed ? t('Could not load models.') : effort.levels.length ? t('New chats start with this model and effort.') : t('New chats start with this model.')}>
            <ModelControl isLoading={!listed} hasFailed={modelsFailed && !listed} onRetry={reread}>
              <span className="settings-buttons settings-model-controls">
                <ModelSelect label={t('Default model')} value={defaultModel && rules.keyOf(defaultModel)} placeholder={t('No models')} isDisabled={!available.length} options={rules.modelOptions(available)} onChange={key => save('defaultModel', rules.withChoice(defaultModel, key, available))} />
                {defaultModel && effort.levels.length ? (
                  <Select label={t('Default effort')} value={effort.level} options={effort.levels.map(level => ({value: level, label: THINKING_WORDS[level] ?? level}))} onChange={level => save('defaultModel', {...defaultModel, thinkingLevel: level})} />
                ) : null}
              </span>
            </ModelControl>
          </Row>
          <Row title={t('Git writing model')} description={t('Writes suggested commit messages and pull request drafts. The selected provider receives the relevant code changes.')}>
            <ModelControl isLoading={!listed} hasFailed={modelsFailed && !listed} onRetry={reread}>
              <span className="settings-buttons settings-model-controls">
                <ModelSelect label={t('Git writing model')} value={writer ? rules.keyOf(writer) : ''} placeholder={writer?.modelId} options={[
                  {value: '', label: t('Use the chat’s model')}, ...rules.modelOptions(available),
                ]} onChange={key => save('codeWritingModel', key ? rules.withWriterChoice(writer ?? undefined, key, available) : null)} />
                {writer && writerEffort.levels.length ? (
                  <Select label={t('Git writing effort')} value={writerEffort.level} options={writerEffort.levels.map(level => ({value: level, label: THINKING_WORDS[level] ?? level}))} onChange={level => save('codeWritingModel', {...writer, thinkingLevel: level})} />
                ) : null}
                {writer ? <button type="button" className="kit-button kit-button--secondary" disabled={isTestingWriter} onClick={() => void testWriter()}>
                  {isTestingWriter ? <Spinner /> : null}{t('Test')}
                </button> : null}
              </span>
            </ModelControl>
          </Row>
          <Row title={t('Computer use model')} description={t('Screenshots go to the model selected in the chat. Choose a model with image support for visual tasks.')} />
          <Row title={t('Image generation model')} description={imagesFailed && !imagesListed ? t('Could not load models.') : hasImageModels || !imagesListed ? t('Model used to generate and edit images') : t('Connect OpenAI, Google, xAI, Vercel AI Gateway or OpenRouter to generate and edit images')}>
            <ModelControl isLoading={!imagesListed} hasFailed={imagesFailed && !imagesListed} onRetry={reread}>
              <ModelSelect label={t('Image generation model')} value={imageModel && images.some(model => model.provider === imageModel.provider && model.id === imageModel.modelId) ? rules.keyOf(imageModel) : undefined} placeholder={hasImageModels ? t('Selected automatically') : t('Unavailable')} isDisabled={!hasImageModels} options={rules.modelOptions(images)} onChange={key => save('imageGenerationModel', {...(settings.imageGenerationModel as object | null | undefined), ...rules.choiceOf(key)})} />
            </ModelControl>
          </Row>
        </Group>
      </Section>
      <ModelFallbacks env={env} available={available} cliRows={cliRows} />
      <Section title={t('Advanced')}>
        <Group>
          {/* It can cost a request per compaction on the person's own key, so its switch is always shown. */}
          <Row title={t('Prepare summaries early')} description={t('Write a long chat’s summary before it compacts, so replies don’t wait. Can add one request per compaction.')}>
            <Switch label={t('Prepare summaries early')} isOn={compaction.background !== false} isDisabled={isSavingCompaction} onChange={background => saveCompaction({...compaction, background})} />
          </Row>
          { }
          {(<>
            <Row title={t('Auto-compaction limit')} description={t('Percent of each model’s context window')}>
              <span className="settings-buttons">
                <LimitField label={t('Default auto-compaction limit')} unit="%" saved={String(compaction.thresholdPercent ?? rules.DEFAULT_PERCENT)} read={rules.typedPercent} isDisabled={isSavingCompaction} onCommit={percent => saveCompaction(rules.withPercent(compaction, percent))} />
                <RowMenu label={t('Auto-compaction limit options')} actions={[{label: t('Reset limit'), onPress: () => saveCompaction(rules.withPercent(compaction, rules.DEFAULT_PERCENT))}]} />
              </span>
            </Row>
            {limits.map(([key, tokens]) => (
              <Row key={key} title={nameOf(key) ?? key} description={nameOf(key) ? undefined : t('Model unavailable — connect its provider to use this limit')}>
                <span className="settings-buttons">
                  {nameOf(key) ? <LimitField label={t('Tokens before {1} auto-compacts', nameOf(key))} unit="tokens" saved={rules.shownTokens(tokens)} read={rules.typedTokens} isDisabled={isSavingCompaction} onCommit={next => saveCompaction(rules.withModelLimit(compaction, key, next))} /> : null}
                  <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" aria-label={t('Remove limit for {1}', nameOf(key) ?? key)} disabled={isSavingCompaction} onClick={() => saveCompaction(rules.withModelLimit(compaction, key, undefined))}>
                    <X size={16} strokeWidth={1.75} aria-hidden />
                  </button>
                </span>
              </Row>
            ))}
            <Row title={t('Customize')} description={t('Give one model its own limit.')}>
              <ModelSelect label={t('Customize a model’s limit')} value={undefined} placeholder={t('Choose a model')} isDisabled={!withoutLimit.length || isSavingCompaction} options={withoutLimit.map(model => ({value: model.key, label: model.name}))} onChange={key => saveCompaction(rules.withModelLimit(compaction, key, rules.seededLimit(withoutLimit.find(model => model.key === key)!.contextWindow!, compaction)))} />
            </Row>
          </>)}
        </Group>
      </Section>
      <ConnectDialogs env={env} current={connecting} existingProviderIds={(providers ?? []).map(provider => provider.id)} onClose={() => setConnecting(undefined)} onSaved={reread} />
      {browse && <ProviderModels key={browse.id} env={env} provider={browse} available={available} failed={modelsFailed} catalogUnavailable={cliRows[browse.id]?.modelCatalogUnavailable} onRetry={reread} onClose={() => setBrowse(undefined)} />}
      {gateway ? <GatewayPicker env={env} providerId={gateway} onClose={() => setGateway(undefined)} onSaved={reread} /> : null}
    </Page>
  );
}
