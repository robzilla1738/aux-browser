import {Star} from 'lucide-react';
import {useEffect, useState} from 'react';
import {keyOf, matchesModel, toggled, type AvailableModel} from '../../chat/composer/models.ts';
import {useModelPreferences} from '../../chat/composer/use-model-preferences.ts';
import {t} from '../../strings/t.ts';
import type {Env} from '../env.ts';
import {plainMessage} from '../toasts.ts';
import {Dialog, Spinner} from '../kit/Kit.tsx';
import {estimateOf, type Credential} from './models-page.ts';

export function ProviderModels({env, provider, available, failed, catalogUnavailable, onRetry, onClose}: {env: Env; provider: Credential; available: AvailableModel[]; failed: boolean; catalogUnavailable?: boolean | undefined; onRetry(): void; onClose(): void}) {
  const {id, name} = provider;
  const remote = id === 'openrouter' || id === 'vercel-ai-gateway' || id === 'cloudflare-ai-gateway';
  const [catalog, setCatalog] = useState<AvailableModel[]>();
  const [catalogError, setCatalogError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [checking, setChecking] = useState(false);
  useEffect(() => {
    if (!remote) return;
    let current = true;
    setCatalogError(undefined);
    setCatalog(undefined);
    void env.daemon.binding().then(async ({accountId}) => {
      if (attempt) await env.daemon.mutate('models.refreshProvider', {accountId, providerId: id});
      return id === 'openrouter'
        ? env.daemon.query('models.searchOpenRouterModels', {accountId, query: ''})
        : env.daemon.query('models.searchAiGatewayModels', {accountId, providerId: id, query: ''});
    }).then(result => {
      if (!Array.isArray(result)) throw Error();
      if (current) setCatalog(result as AvailableModel[]);
    }).catch(error => { if (current) setCatalogError(plainMessage(error, t('Could not refresh models'))); });
    return () => { current = false; };
  }, [env.daemon, env.accountId, id, remote, attempt]);
  const models = remote ? catalog ?? [] : available.filter(model => model.provider === id);
  const error = catalogError ?? (!remote && (failed || catalogUnavailable) ? t('Could not refresh models') : undefined);
  const loading = checking || (remote && !catalog && !error);
  async function retry() {
    if (remote) return setAttempt(value => value + 1);
    if (!catalogUnavailable) return onRetry();
    setChecking(true);
    setCatalogError(undefined);
    try {
      const {accountId} = await env.daemon.binding();
      await env.daemon.mutate('models.refreshProvider', {accountId, providerId: id});
      onRetry();
    } catch (failure) {
      setCatalogError(plainMessage(failure, t('Could not refresh models')));
    } finally {
      setChecking(false);
    }
  }
  const [query, setQuery] = useState('');
  const [preferences, save] = useModelPreferences();
  const visible = models.filter(model => matchesModel(query, model.name, model.id)).map(model => {
    const key = keyOf(id, model.id), {estimatedContextWindow, estimatedPrice} = model.provenance ?? {};
    return {model, key, favorite: preferences.favorites.includes(key), estimate: estimateOf({contextWindow: estimatedContextWindow, inputPrice: estimatedPrice?.input, outputPrice: estimatedPrice?.output})};
  }).sort((a, b) => Number(b.favorite) - Number(a.favorite) || Number(!!a.model.deprecated) - Number(!!b.model.deprecated) || a.model.name.localeCompare(b.model.name, undefined, {numeric: true, sensitivity: 'base'}));
  return <Dialog title={t('{1} models', name)} isOpen width={420} onClose={onClose} footer={<button type="button" className="kit-button kit-button--secondary" onClick={onClose}>{t('Done')}</button>}>
    <input className="kit-input" type="search" aria-label={t('Search models')} placeholder={t('Search models')} value={query} onChange={event => setQuery(event.target.value)} />
    <div className="settings-gateway-list settings-provider-models">
      {visible.map(({model, key, favorite, estimate}) => <button key={key} type="button" className="kit-menu__item" aria-label={t('{1} · {2}', model.name, t('Favorites'))} aria-describedby={estimate ? `estimate-${key}` : undefined} aria-pressed={favorite} onClick={() => save(toggled(preferences, 'favorites', key))}>
        <span>{model.name}{model.name !== model.id && <small>{model.id}</small>}{estimate && <small id={`estimate-${key}`}>{estimate}</small>}{model.deprecated && <small>{t('Deprecated')}</small>}</span>
        <Star size={16} strokeWidth={1.75} fill={favorite ? 'currentColor' : 'none'} aria-hidden />
      </button>)}
      {loading && <span role="status" aria-label={t('Loading…')}><Spinner /></span>}
      {!loading && error && <p role="alert">{error} <button type="button" className="kit-button kit-button--secondary" onClick={() => void retry()}>{t('Retry')}</button></p>}
      {!loading && !error && !visible.length && <p role="status">{query ? t('No matching models') : t('No models are available')}</p>}
    </div>
  </Dialog>;
}
