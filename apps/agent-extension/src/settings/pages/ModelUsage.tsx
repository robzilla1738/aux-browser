import {ChevronLeft, Plus, RefreshCw, Trash2} from 'lucide-react';
import {useEffect, useState, type CSSProperties} from 'react';
import {modelOf, providerLabel, type AvailableModel} from '../../chat/composer/models.ts';
import {ProviderLogo} from '../../kit/ProviderLogo.tsx';
import {t} from '../../strings/t.ts';
import type {Env} from '../env.ts';
import {LocalSessions} from './LocalSessions.tsx';
import {Failed, Group, Row, Select, Skeleton} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';
import {CustomQuotaSourceDialog, ModelAliasDialog, PriceOverrideDialog, type CustomQuotaSource, type ModelAlias, type PriceOverride, type UsageConfig} from './UsageOverridesDialogs.tsx';

/** A model's price in US dollars per million tokens, as models.dev lists it or overridden locally. */
export type Price = {input: number; output: number; cacheRead: number; cacheWrite: number};
export type GroupUsage = {source?: 'archive'; provider: string | null; modelId: string | null; projectId: string | null; projectName: string | null;
  input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number;
  reportedUsd: number | null; estimatedUsd: number | null; equivalentUsd: number | null; unknownPrices: number;
  price?: Price | null; paidBy?: 'api' | 'subscription'};
type Report = {
  days: 7 | 30 | 90 | 92;
  projects: {id: string; name: string}[];
  groups: GroupUsage[];
  windows: {provider: string; observedAt: string; limits: {id: string; label: string; usedPercent: number; resetsAt?: string}[]}[];
  archiveRetentionDays?: number;
  archivedEventsCount?: number;
  sourcesBreakdown?: {auxTurns: number; claudeCli: number; codexCli: number};
};
type BankedResetCredit = {available: number; unit: 'credits' | 'resets' | 'usd'; label: string; expiresAt: number | null; redeemable: boolean; redeemUrl?: string};
type QuotaSummary = {
  observedAt: string;
  subscriptions: {providerId: string; label: string; windows: {id: string; usedPercent: number; resetsAt: number | null}[]; bankedCredits?: BankedResetCredit; error?: string}[];
  agy: {available: true; observedAt: string; description?: string; groups: {name: string; description?: string; buckets: {id: string; name: string; window: string; usedPercent: number; remainingPercent: number; resetsAt: string | null}[]}[]} | null;
  customSources: {id: string; name: string; ok: boolean; observedAt: string; latencyMs: number; windows: {id: string; label: string; usedPercent: number; resetsAt: string | null}[]; error?: string}[];
};
export type Estimate = {usd: number; kind: 'api' | 'equivalent'; isPartial: boolean};

/** Each kind of token times the model's price per million. Without a price, what the replies recorded. */
export function estimateOf(row: GroupUsage): Estimate | undefined {
  const kind = row.paidBy === 'subscription' || (row.paidBy === undefined && row.equivalentUsd !== null) ? 'equivalent' : 'api';
  if (row.reportedUsd !== null && row.unknownPrices === 0 && row.estimatedUsd === null && row.equivalentUsd === null) return {usd: row.reportedUsd, kind: 'api', isPartial: false};
  if (row.price) {
    const {input, output, cacheRead, cacheWrite} = row.price;
    return {usd: (row.input * input + row.output * output + row.cacheRead * cacheRead + row.cacheWrite * cacheWrite) / 1e6, kind, isPartial: false};
  }
  const recorded = [row.reportedUsd, row.estimatedUsd, row.equivalentUsd].filter(amount => amount !== null);
  return recorded.length ? {usd: recorded.reduce((sum, amount) => sum + amount, 0), kind, isPartial: row.unknownPrices > 0} : undefined;
}

const number = new Intl.NumberFormat();
const usd = new Intl.NumberFormat(undefined, {style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2});
const cents = new Intl.NumberFormat(undefined, {style: 'currency', currency: 'USD', maximumSignificantDigits: 2});
const dollars = (amount: number) => (amount > 0 && amount < 0.01 ? cents : usd).format(amount);
const time = new Intl.DateTimeFormat(undefined, {dateStyle: 'medium', timeStyle: 'short'});
const percentage = new Intl.NumberFormat(undefined, {style: 'percent', maximumFractionDigits: 1});
const range = [7, 30, 90, 92] as const;
const kindLabel = (kind: Estimate['kind']) => (kind === 'api' ? t('Est. API cost') : t('API-equivalent'));
const unpriced = (count: number, isTurns: boolean) => count === 1
  ? (isTurns ? t('1 turn without a price') : t('1 reply without a price'))
  : isTurns ? t('{1} turns without a price', number.format(count)) : t('{1} replies without a price', number.format(count));
const share = (part: number, whole: number) => whole > 0 ? Math.min(1, part / whole) : 0;
const Bar = ({fraction}: {fraction: number}) => <span className="settings-usage__bar" style={{'--aux-usage-share': fraction} as CSSProperties} aria-hidden />;

const windowLabel = (id: string) => (id === 'five_hour' ? t('Five-hour') : id === 'seven_day' || id === 'weekly' ? t('Weekly') : id === 'monthly' ? t('Monthly') : id);

export function ModelUsage({env, available, onBack}: {env: Env; available: AvailableModel[]; onBack(): void}) {
  const [sessions, setSessions] = useState(false);
  const [origin, setOrigin] = useState('all');
  const [sort, setSort] = useState('tokens');
  const [days, setDays] = useState<Report['days']>(30);
  const [scope, setScope] = useState('all');
  const [provider, setProvider] = useState('');
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<Report | 'failed'>();
  const [projects, setProjects] = useState<Report['projects']>([]);
  const [quotas, setQuotas] = useState<QuotaSummary>();
  const [config, setConfig] = useState<UsageConfig>();
  const [syncingArchive, setSyncingArchive] = useState(false);
  const [redeemingProvider, setRedeemingProvider] = useState<string>();
  const [dialog, setDialog] = useState<'quota' | 'price' | 'alias'>();
  const projectId = scope === 'all' ? undefined : scope === 'unassigned' ? null : scope.slice('project:'.length);

  useEffect(() => {
    let current = true;
    setResult(undefined);
    void env.daemon.binding().then(async ({accountId}) => {
      const reportPromise = env.daemon.query('models.usageReport', {accountId, days, ...(projectId === undefined ? {} : {projectId})});
      const quotaPromise = env.daemon.query('models.quotaSummary', {accountId}).catch(() => undefined);
      const configPromise = env.daemon.query('models.getUsageConfig', {accountId}).catch(() => undefined);
      void quotaPromise.then(reply => { if (current && reply) setQuotas(reply as QuotaSummary); });
      void configPromise.then(reply => { if (current && reply) setConfig(reply as UsageConfig); });
      const response = await reportPromise;
      if (!current) return;
      const report = response as Report;
      if (!report || !Array.isArray(report.projects) || !Array.isArray(report.groups) || !Array.isArray(report.windows)) {
        setResult('failed');
        return;
      }
      setProjects(report.projects);
      setResult(report);
    }).catch(() => { if (current) setResult('failed'); });
    return () => { current = false; };
  }, [env.daemon, days, projectId, retry]);

  const saveConfig = async (patch: Partial<UsageConfig>) => {
    const {accountId} = await env.daemon.binding();
    const updated = (await env.daemon.mutate('models.setUsageConfig', {accountId, ...patch})) as UsageConfig;
    setConfig(updated);
    setRetry(value => value + 1);
  };

  const syncArchive = async () => {
    setSyncingArchive(true);
    try {
      const {accountId} = await env.daemon.binding();
      const res = (await env.daemon.mutate('models.syncUsageArchive', {accountId})) as {insertedEvents: number; totalArchivedEvents: number};
      env.toaster.show({
        kind: 'success',
        title: res.totalArchivedEvents === 1
          ? t('Synced 92-day archive (1 record)')
          : t('Synced 92-day archive ({1} records)', number.format(res.totalArchivedEvents)),
      });
      setRetry(value => value + 1);
    } catch (err) {
      env.toaster.show({kind: 'error', title: messageOf(err) || t('Could not sync usage archive.')});
    } finally {
      setSyncingArchive(false);
    }
  };

  const redeemCredit = async (providerId: string) => {
    setRedeemingProvider(providerId);
    try {
      const {accountId} = await env.daemon.binding();
      const res = (await env.daemon.mutate('models.redeemQuotaCredit', {accountId, providerId})) as {
        redeemed: boolean; action?: string; url?: string; message: string;
      };
      if (res.redeemed) {
        env.toaster.show({kind: 'success', title: res.message});
        setRetry(value => value + 1);
      } else if (res.url) {
        window.open(res.url, '_blank', 'noopener,noreferrer');
        env.toaster.show({kind: 'success', title: res.message});
      } else {
        env.toaster.show({kind: 'error', title: res.message});
      }
    } catch (err) {
      env.toaster.show({kind: 'error', title: messageOf(err) || t('Could not redeem reset credit.')});
    } finally {
      setRedeemingProvider(undefined);
    }
  };

  const report = result === 'failed' ? undefined : result;
  const label = (id: string) => providerLabel(available, id);
  const providers = [...new Set([...(report?.groups ?? []).flatMap(row => row.provider === null ? [] : [row.provider]), ...(report?.windows ?? []).map(row => row.provider)])]
    .sort((a, b) => label(a).localeCompare(label(b)));
  const visible = (report?.groups ?? []).filter(row => (!provider || row.provider === provider) &&
    (origin === 'all' || (origin === 'archive') === (row.source === 'archive'))).sort((a, b) => {
    if (sort === 'name') return (a.modelId ?? '').localeCompare(b.modelId ?? '');
    if (sort === 'cost') return (estimateOf(b)?.usd ?? -1) - (estimateOf(a)?.usd ?? -1);
    return b.totalTokens - a.totalTokens;
  });
  const limits = (report?.windows ?? []).filter(row => !provider || row.provider === provider);
  const total = visible.reduce((sum, row) => sum + row.totalTokens, 0);
  const estimates = visible.map(estimateOf);
  const totals = (['api', 'equivalent'] as const).flatMap(kind => {
    const amounts = estimates.flatMap(estimate => estimate?.kind === kind ? [estimate.usd] : []);
    return amounts.length ? [[kindLabel(kind), amounts.reduce((sum, amount) => sum + amount, 0)] as const] : [];
  });
  const hasLiveQuotas = Boolean(
    limits.length
    || quotas?.subscriptions.length
    || quotas?.agy?.groups.length
    || quotas?.customSources.length,
  );
  const overrideCount = (config?.customQuotaSources.length ?? 0) + (config?.priceOverrides.length ?? 0) + (config?.modelAliases.length ?? 0);

  return (
    <div className="settings-usage">
      <button type="button" className="kit-button kit-button--ghost kit-button--sm settings-usage__back" onClick={onBack}>
        <ChevronLeft size={16} strokeWidth={1.75} aria-hidden />{t('Models')}
      </button>
      <header className="settings-title">
        <h1>{t('Model usage')}</h1>
      </header>
      <div className="settings-usage__views" role="group" aria-label={t('View')}>
        <button type="button" className="kit-button kit-button--sm" aria-pressed={!sessions} onClick={() => setSessions(false)}>{t('Usage')}</button>
        <button type="button" className="kit-button kit-button--sm" aria-pressed={sessions} onClick={() => setSessions(true)}>{t('Local sessions')}</button>
      </div>
      {sessions ? <LocalSessions env={env} /> : <>
      <div className="settings-usage__quiet">{t('API-equivalent estimates what subscription usage would cost at API rates.')}</div>
      <div className="settings-usage__filters">
        <Select label={t('Source')} isSmall value={origin} options={[{value: 'all', label: t('All sources')}, {value: 'aux', label: 'Aux'}, {value: 'archive', label: t('CLI archive')}]} onChange={value => {setOrigin(value); setProvider(''); if (value === 'archive') setScope('all');}} />
        <Select label={t('Sort by')} isSmall value={sort} options={[{value: 'tokens', label: t('Most tokens')}, {value: 'cost', label: t('Highest cost')}, {value: 'name', label: t('Model name')}]} onChange={setSort} />
        <Select<Report['days']> label={t('Period')} isSmall value={days} options={range.map(value => ({value, label: t('Last {1} days', value)}))} onChange={value => (setDays(value), setProvider(''))} />
        {origin !== 'archive' ? <Select label={t('Project')} isSmall value={scope} options={[{value: 'all', label: t('All Projects')}, {value: 'unassigned', label: t('No Project')}, ...projects.map(row => ({value: 'project:' + row.id, label: row.name}))]}
          onChange={value => (setScope(value), setProvider(''))} /> : null}
        <Select label={t('Provider')} isSmall value={provider} options={[{value: '', label: t('All providers')}, ...providers.map(id => ({value: id, label: label(id)}))]} onChange={setProvider} />
        {report ? (
          <button type="button" className="kit-button kit-button--ghost kit-button--sm" disabled={syncingArchive} onClick={() => void syncArchive()}>
            <RefreshCw size={14} strokeWidth={1.75} aria-hidden />
            {syncingArchive ? t('Syncing…') : t('Sync archive')}
          </button>
        ) : null}
      </div>
      {!result ? <Skeleton width="100%" height={168} radius="calc(var(--aux-radius-lg) * var(--aux-corner-extent))" /> : null}
      {result === 'failed' ? <Failed title={t('Could not load model usage.')} onRetry={() => setRetry(value => value + 1)} /> : null}
      {report && !visible.length ? <Group><Row title={t('No recorded model usage')} description={t('Usage appears here after a chat records token counts or pricing.')} /></Group> : null}
      {visible.length ? (
        <dl className="settings-usage__summary">
          <div><dt>{t('Tokens')}</dt><dd>{number.format(total)}</dd></div>
          {totals.map(([name, amount]) => <div key={name}><dt>{name}</dt><dd>{dollars(amount)}</dd></div>)}
          {origin !== 'aux' && scope === 'all' && report?.archivedEventsCount ? (
            <div><dt>{t('{1}-day CLI archive', report.archiveRetentionDays ?? 92)}</dt><dd>{number.format(report.archivedEventsCount)}</dd></div>
          ) : null}
        </dl>
      ) : null}
      {origin !== 'aux' && scope === 'all' ? <p className="settings-usage__note">{t('Sync archive adds the last 92 days of local Claude Code and Codex usage. Chats continued in Aux may appear in both sources.')}</p> : null}
      {estimates.some(estimate => !estimate || estimate.isPartial) ? <p className="settings-usage__note">{t('Costs leave out usage without a recorded price.')}</p> : null}
      {visible.length ? (
        <div className="settings-usage__table-area">
          <table className="settings-usage__table">
            <thead>
              <tr>
                <th scope="col">{t('Model')}</th>
                <th scope="col">{t('Tokens')}</th>
                <th scope="col">{t('Input')}</th>
                <th scope="col">{t('Output')}</th>
                <th scope="col">{t('Cache read')}</th>
                <th scope="col">{t('Cache write')}</th>
                <th scope="col">{t('Cost')}</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((row, index) => {
                const model = row.provider && row.modelId ? modelOf(available, {provider: row.provider, modelId: row.modelId}) : undefined;
                const isUnattributed = row.provider === null && row.modelId === null;
                const name = isUnattributed ? t('Model unknown (older chats)') : model?.name ?? row.modelId ?? t('Model not recorded');
                const origin = [...(row.provider ? [label(row.provider)] : []), row.projectName ?? t('No Project')].join(' · ');
                const estimate = estimates[index], fraction = share(row.totalTokens, total);
                return (
                  <tr key={JSON.stringify([row.projectId, row.projectName, row.provider, row.modelId])}>
                    <th scope="row">
                      <span className="settings-usage__model">
                        <ProviderLogo provider={row.provider ?? ''} size={28} />
                        <span className="settings-usage__stack">
                          <span className="settings-usage__name" dir={model?.name || row.modelId ? 'ltr' : undefined} title={row.modelId ?? undefined}>{name}</span>
                          <span className="settings-usage__quiet">{origin}</span>
                        </span>
                      </span>
                    </th>
                    <td>
                      <span className="settings-usage__stack">
                        <span>{number.format(row.totalTokens)}</span>
                        <span className="settings-usage__share"><Bar fraction={fraction} /><span className="settings-usage__quiet">{percentage.format(fraction)}</span></span>
                      </span>
                    </td>
                    <td>{number.format(row.input)}</td>
                    <td>{number.format(row.output)}</td>
                    <td>{number.format(row.cacheRead)}</td>
                    <td>{number.format(row.cacheWrite)}</td>
                    <td>
                      <span className="settings-usage__stack">
                        {estimate ? <span className="settings-usage__cost">{dollars(estimate.usd)}</span> : <span className="settings-usage__quiet">—</span>}
                        {estimate ? <span className="settings-usage__quiet">{kindLabel(estimate.kind)}</span> : null}
                        {row.unknownPrices && (!estimate || estimate.isPartial) ? <span className="settings-usage__quiet">{unpriced(row.unknownPrices, isUnattributed)}</span> : null}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : null}

      {report ? <h2 className="settings-usage__heading">{t('Subscription limits')}</h2> : null}
      {report && !hasLiveQuotas ? <Group><Row title={t('No recent limits reported')} description={t('A supported provider can report remaining capacity during a chat.')} /></Group> : null}
      {hasLiveQuotas ? (
        <ul className="settings-group settings-usage__limits">
          {limits.map(window => (
            <li key={`cli:${window.provider}`} className="settings-usage__window">
              <ProviderLogo provider={window.provider} size={28} />
              <div className="settings-usage__stack">
                <div className="settings-usage__line">
                  <span className="settings-usage__name">{label(window.provider)}</span>
                  <span className="settings-usage__quiet">{t('Reported {1}', time.format(new Date(window.observedAt)))}</span>
                </div>
                {window.limits.map(limit => {
                  const used = Math.min(100, Math.max(0, limit.usedPercent));
                  return (
                    <div key={limit.id} className="settings-usage__limit">
                      <div className="settings-usage__line">
                        <span>{limit.label}</span>
                        <span>{t('{1} remaining', percentage.format((100 - used) / 100))}</span>
                      </div>
                      <Bar fraction={(100 - used) / 100} />
                      <span className="settings-usage__quiet">{limit.resetsAt ? t('Resets {1}', time.format(new Date(limit.resetsAt))) : t('Reset time unavailable')}</span>
                    </div>
                  );
                })}
              </div>
            </li>
          ))}
          {(quotas?.subscriptions ?? []).map(sub => (
            <li key={`sub:${sub.providerId}`} className="settings-usage__window">
              <ProviderLogo provider={sub.providerId} size={28} />
              <div className="settings-usage__stack">
                <div className="settings-usage__line">
                  <span className="settings-usage__name">{sub.label}</span>
                  {sub.bankedCredits?.redeemable ? (
                    <button
                      type="button"
                      className="kit-button kit-button--outline kit-button--sm"
                      disabled={redeemingProvider === sub.providerId}
                      onClick={() => void redeemCredit(sub.providerId)}
                    >
                      {t('Redeem credit')}
                    </button>
                  ) : null}
                </div>
                {sub.windows.map(win => {
                  const used = Math.min(100, Math.max(0, win.usedPercent));
                  return (
                    <div key={win.id} className="settings-usage__limit">
                      <div className="settings-usage__line">
                        <span>{windowLabel(win.id)}</span>
                        <span>{t('{1} remaining', percentage.format((100 - used) / 100))}</span>
                      </div>
                      <Bar fraction={(100 - used) / 100} />
                      <span className="settings-usage__quiet">
                        {win.resetsAt ? t('Resets {1}', time.format(new Date(win.resetsAt * 1000))) : t('Reset time unavailable')}
                      </span>
                    </div>
                  );
                })}
                {sub.bankedCredits ? (
                  <span className="settings-usage__quiet">
                    {t('{1}: {2} available', sub.bankedCredits.label, sub.bankedCredits.available)}
                  </span>
                ) : null}
              </div>
            </li>
          ))}
          {quotas?.agy?.groups.map(group => (
            <li key={`agy:${group.name}`} className="settings-usage__window">
              <ProviderLogo provider="google" size={28} />
              <div className="settings-usage__stack">
                <div className="settings-usage__line">
                  <span className="settings-usage__name">{group.name}</span>
                  <span className="settings-usage__quiet">agy</span>
                </div>
                {group.buckets.map(bucket => {
                  const rem = Math.min(100, Math.max(0, bucket.remainingPercent));
                  return (
                    <div key={bucket.id} className="settings-usage__limit">
                      <div className="settings-usage__line">
                        <span dir="ltr">{bucket.name}</span>
                        <span>{t('{1} remaining', percentage.format(rem / 100))}</span>
                      </div>
                      <Bar fraction={rem / 100} />
                      <span className="settings-usage__quiet">
                        {bucket.resetsAt ? t('Resets {1}', time.format(new Date(bucket.resetsAt))) : t('Full capacity')}
                      </span>
                    </div>
                  );
                })}
              </div>
            </li>
          ))}
          {(quotas?.customSources ?? []).map(src => (
            <li key={`custom:${src.id}`} className="settings-usage__window">
              <ProviderLogo provider="" size={28} />
              <div className="settings-usage__stack">
                <div className="settings-usage__line">
                  <span className="settings-usage__name">{src.name}</span>
                  <span className="settings-usage__quiet">{src.ok ? `${src.latencyMs}ms` : src.error ?? t('Unavailable')}</span>
                </div>
                {src.windows.map(win => {
                  const used = Math.min(100, Math.max(0, win.usedPercent));
                  return (
                    <div key={win.id} className="settings-usage__limit">
                      <div className="settings-usage__line">
                        <span>{win.label}</span>
                        <span>{t('{1} remaining', percentage.format((100 - used) / 100))}</span>
                      </div>
                      <Bar fraction={(100 - used) / 100} />
                      <span className="settings-usage__quiet">
                        {win.resetsAt ? t('Resets {1}', time.format(new Date(win.resetsAt))) : t('Reset time unavailable')}
                      </span>
                    </div>
                  );
                })}
              </div>
            </li>
          ))}
        </ul>
      ) : null}

      {config ? (
        <details className="settings-usage__config" open={overrideCount > 0 || undefined}>
          <summary className="settings-usage__heading settings-usage__config-summary">
            {overrideCount > 0 ? t('Quota sources, prices & aliases ({1})', overrideCount) : t('Quota sources, prices & aliases')}
          </summary>
          <div className="settings-usage__config-body">
            <Group>
              <Row
                title={t('Custom quota sources')}
                description={t('Poll your own HTTP endpoints for live quota bars.')}
              >
                <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => setDialog('quota')}>
                  <Plus size={14} strokeWidth={1.75} aria-hidden />{t('Add')}
                </button>
              </Row>
              {config.customQuotaSources.map(src => (
                <Row key={src.id} title={src.name} description={`\u2066${src.url}\u2069`}>
                  <button
                    type="button"
                    className="kit-button kit-button--ghost kit-button--icon-sm"
                    aria-label={t('Remove {1}', src.name)}
                    onClick={() => void saveConfig({customQuotaSources: config.customQuotaSources.filter(item => item.id !== src.id)})}
                  >
                    <Trash2 size={14} strokeWidth={1.75} aria-hidden />
                  </button>
                </Row>
              ))}
              <Row
                title={t('Custom price overrides')}
                description={t('Override per-million token pricing for cost estimates.')}
              >
                <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => setDialog('price')}>
                  <Plus size={14} strokeWidth={1.75} aria-hidden />{t('Add')}
                </button>
              </Row>
              {config.priceOverrides.map((ov, idx) => (
                <Row
                  key={`${ov.provider}/${ov.modelId}:${idx}`}
                  title={`\u2066${ov.provider}/${ov.modelId}\u2069`}
                  description={t('${1} in / ${2} out per 1M', ov.input, ov.output)}
                >
                  <button
                    type="button"
                    className="kit-button kit-button--ghost kit-button--icon-sm"
                    aria-label={t('Remove {1}', ov.modelId)}
                    onClick={() => void saveConfig({priceOverrides: config.priceOverrides.filter((_, i) => i !== idx)})}
                  >
                    <Trash2 size={14} strokeWidth={1.75} aria-hidden />
                  </button>
                </Row>
              ))}
              <Row
                title={t('Model aliases')}
                description={t('Short names mapped to any configured provider and model.')}
              >
                <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => setDialog('alias')}>
                  <Plus size={14} strokeWidth={1.75} aria-hidden />{t('Add')}
                </button>
              </Row>
              {config.modelAliases.map((al, idx) => (
                <Row
                  key={`${al.alias}:${idx}`}
                  title={al.alias}
                  description={`\u2066${al.provider}/${al.modelId}\u2069${al.label ? ` · ${al.label}` : ''}`}
                >
                  <button
                    type="button"
                    className="kit-button kit-button--ghost kit-button--icon-sm"
                    aria-label={t('Remove {1}', al.alias)}
                    onClick={() => void saveConfig({modelAliases: config.modelAliases.filter((_, i) => i !== idx)})}
                  >
                    <Trash2 size={14} strokeWidth={1.75} aria-hidden />
                  </button>
                </Row>
              ))}
            </Group>
          </div>
        </details>
      ) : null}

      </>}
      {dialog === 'quota' && config ? (
        <CustomQuotaSourceDialog
          env={env}
          onClose={() => setDialog(undefined)}
          onSave={async (source: CustomQuotaSource) => {
            await saveConfig({customQuotaSources: [...config.customQuotaSources, source]});
          }}
        />
      ) : null}
      {dialog === 'price' && config ? (
        <PriceOverrideDialog
          onClose={() => setDialog(undefined)}
          onSave={async (override: PriceOverride) => {
            const next = config.priceOverrides.filter(item => !(item.provider === override.provider && item.modelId === override.modelId));
            await saveConfig({priceOverrides: [...next, override]});
          }}
        />
      ) : null}
      {dialog === 'alias' && config ? (
        <ModelAliasDialog
          onClose={() => setDialog(undefined)}
          onSave={async (alias: ModelAlias) => {
            const next = config.modelAliases.filter(item => item.alias.toLowerCase() !== alias.alias.toLowerCase());
            await saveConfig({modelAliases: [...next, alias]});
          }}
        />
      ) : null}
    </div>
  );
}
