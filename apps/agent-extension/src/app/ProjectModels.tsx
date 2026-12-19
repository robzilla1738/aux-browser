import {useEffect, useState} from 'react';
import {providerName, type AvailableModel, type ProjectModelPolicy} from '../chat/composer/models.ts';
import {Select, Spinner} from '../settings/kit/Kit.tsx';
import {messageOf} from '../settings/toasts.ts';
import {t} from '../strings/t.ts';
import type {AppEnv} from './env.ts';
import type {Workspace} from '../chat/composer/draft-store.ts';

const OPEN_POLICY: ProjectModelPolicy = {preferred: null, allowedProviders: []};
const keyOf = (model: {provider: string; modelId: string}) => JSON.stringify([model.provider, model.modelId]);

export function ProjectModels({env, id, saved = OPEN_POLICY, readOnly}: {env: AppEnv; id: string; saved?: ProjectModelPolicy; readOnly: boolean}) {
  const [current, setCurrent] = useState(saved);
  const [draft, setDraft] = useState(saved);
  const [models, setModels] = useState<AvailableModel[]>([]);
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [retry, setRetry] = useState(0);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState('');
  const accountId = Number(env.accountId);
  useEffect(() => {
    let active = true;
    setStatus('loading');
    void env.daemon.query('models.listAvailable', {accountId}).then(rows => {
      if (!active) return;
      setModels(rows as AvailableModel[]);
      setStatus('ready');
    }, () => { if (active) setStatus('failed'); });
    return () => { active = false; };
  }, [env.daemon, accountId, retry]);
  const providers = new Map(models.map(row => [row.provider, row.providerName || providerName(row.provider)]));
  for (const id of draft.allowedProviders) if (!providers.has(id)) providers.set(id, providerName(id));
  const options = [{value: '', label: t('Use account default')}, ...models.filter(row =>
    !draft.allowedProviders.length || draft.allowedProviders.includes(row.provider)).map(row =>
    ({value: keyOf({provider: row.provider, modelId: row.id}), label: `${row.name} · ${providers.get(row.provider)}`}))];
  const value = draft.preferred ? keyOf(draft.preferred) : '';
  if (draft.preferred && !options.some(row => row.value === value))
    options.push({value, label: t('{1} is unavailable', draft.preferred.modelId)});
  const valid = !draft.preferred || !draft.allowedProviders.length || draft.allowedProviders.includes(draft.preferred.provider);
  const save = async () => {
    if (saving || !valid) return;
    setSaving(true);
    setFailure('');
    try {
      const {policy} = await env.daemon.mutate('projects.setModelPolicy', {accountId, id, policy: draft}) as {policy: ProjectModelPolicy};
      setCurrent(policy);
      setDraft(policy);
    } catch (error) {
      setFailure(messageOf(error) || t('Could not save Project model settings.'));
    } finally { setSaving(false); }
  };
  const edit = (patch: Partial<ProjectModelPolicy>) => { setFailure(''); setDraft(previous => ({...previous, ...patch})); };
  return <section className="app-card" aria-label={t('Project models')}>
    <header>
      <strong>{t('Project models')}</strong>
      {!readOnly && <button type="button" className="kit-button kit-button--secondary kit-button--xs app-card__buttons"
        disabled={saving || !valid || JSON.stringify(current) === JSON.stringify(draft)} onClick={() => void save()}>
        {saving && <Spinner />}{t('Save')}
      </button>}
    </header>
    <div className="app-card__body settings-form">
      <div className="settings-field">
        <span>{t('Preferred model for new chats')}</span>
        <Select label={t('Preferred model for new chats')} value={value} options={options}
          isDisabled={readOnly || saving || status === 'loading'} onChange={next => {
            const selected = models.find(row => keyOf({provider: row.provider, modelId: row.id}) === next);
            edit({preferred: selected ? {provider: selected.provider, modelId: selected.id} : null});
          }} />
      </div>
      {status === 'failed' && <button type="button" className="kit-button kit-button--secondary" onClick={() => setRetry(count => count + 1)}>
        {t('Reload models')}
      </button>}
      <fieldset className="settings-field" disabled={readOnly || saving}>
        <legend>{t('Allowed providers')}</legend>
        <small>{t('Choose which providers this Project’s chats can use. Clear the list to allow any connected provider.')}</small>
        {[...providers].map(([provider, label]) => <label className="settings-buttons" key={provider}>
          <input className="kit-checkbox" type="checkbox" checked={draft.allowedProviders.includes(provider)} onChange={event =>
            edit({allowedProviders: event.currentTarget.checked ? [...draft.allowedProviders, provider] : draft.allowedProviders.filter(id => id !== provider)})} />
          {label}
        </label>)}
      </fieldset>
      {!valid && <p role="status">{t('The preferred model must use an allowed provider.')}</p>}
      {failure && <p role="alert">{failure}</p>}
    </div>
  </section>;
}

/** Where this Project's new chats start, Local or New worktree: offered when its folder is in git, and
 * saved as it is chosen. The composer starts with it and can still change it for one chat. */
export function ProjectWorkspace({env, id, saved, readOnly}: {env: AppEnv; id: string; saved: Workspace; readOnly: boolean}) {
  const [current, setCurrent] = useState(saved);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState('');
  const choose = async (next: Workspace) => {
    if (next === current || saving) return;
    setSaving(true);
    setFailure('');
    setCurrent(next);
    try {
      const {workspace} = await env.daemon.mutate('projects.setWorkspace', {accountId: Number(env.accountId), id, workspace: next}) as {workspace: Workspace};
      setCurrent(workspace);
    } catch (error) {
      setCurrent(current);
      setFailure(messageOf(error) || t('Could not save where new chats start.'));
    } finally { setSaving(false); }
  };
  return <section className="app-card" aria-label={t('New chats')}>
    <header><strong>{t('New chats')}</strong></header>
    <div className="app-card__body settings-form">
      <div className="settings-field">
        <span>{t('Start new chats in')}</span>
        <Select label={t('Start new chats in')} value={current} isDisabled={readOnly || saving} onChange={next => void choose(next)}
          options={[{value: 'local' as const, label: t('Local: the Project’s folder')}, {value: 'worktree' as const, label: t('New worktree: a branch of their own')}]} />
      </div>
      {failure && <p role="alert">{failure}</p>}
    </div>
  </section>;
}
