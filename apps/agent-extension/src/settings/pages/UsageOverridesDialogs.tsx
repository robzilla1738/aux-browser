import {useState} from 'react';
import {t} from '../../strings/t.ts';
import type {Env} from '../env.ts';
import {Dialog, Select, Spinner} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';

export interface CustomQuotaSource {
  id: string;
  name: string;
  url: string;
  method?: 'GET' | 'POST';
  authHeaderName?: string;
  authToken?: string;
  usedPercentPath?: string;
  remainingPercentPath?: string;
  resetsAtPath?: string;
  labelPath?: string;
  unit?: 'percent' | 'fraction';
  enabled: boolean;
}

export interface PriceOverride {
  provider: string;
  modelId: string;
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export interface ModelAlias {
  alias: string;
  provider: string;
  modelId: string;
  label?: string;
}

export interface UsageConfig {
  version: 1;
  customQuotaSources: CustomQuotaSource[];
  priceOverrides: PriceOverride[];
  modelAliases: ModelAlias[];
}

export function CustomQuotaSourceDialog({
  env,
  onSave,
  onClose,
}: {
  env: Pick<Env, 'daemon' | 'toaster'>;
  onSave(source: CustomQuotaSource): Promise<void>;
  onClose(): void;
}) {
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [authHeaderName, setAuthHeaderName] = useState('Authorization');
  const [authToken, setAuthToken] = useState('');
  const [usedPercentPath, setUsedPercentPath] = useState('');
  const [remainingPercentPath, setRemainingPercentPath] = useState('');
  const [resetsAtPath, setResetsAtPath] = useState('');
  const [unit, setUnit] = useState<'percent' | 'fraction'>('percent');
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testNote, setTestNote] = useState('');
  const [error, setError] = useState('');

  const buildSource = (): CustomQuotaSource => ({
    id: `q_${Date.now().toString(36)}`,
    name: name.trim(),
    url: url.trim(),
    method: 'GET',
    ...(authHeaderName.trim() ? {authHeaderName: authHeaderName.trim()} : {}),
    ...(authToken.trim() ? {authToken: authToken.trim()} : {}),
    ...(usedPercentPath.trim() ? {usedPercentPath: usedPercentPath.trim()} : {}),
    ...(remainingPercentPath.trim() ? {remainingPercentPath: remainingPercentPath.trim()} : {}),
    ...(resetsAtPath.trim() ? {resetsAtPath: resetsAtPath.trim()} : {}),
    unit,
    enabled: true,
  });

  const canSubmit = Boolean(name.trim() && url.trim() && (usedPercentPath.trim() || remainingPercentPath.trim()));

  const runTest = async () => {
    setTesting(true);
    setError('');
    setTestNote('');
    try {
      const {accountId} = await env.daemon.binding();
      const res = (await env.daemon.mutate('models.testCustomQuotaSource', {accountId, ...buildSource()})) as {
        ok: boolean; latencyMs: number; windows: {usedPercent: number}[]; error?: string;
      };
      if (res.ok && res.windows[0]) {
        setTestNote(t('Connected ({1}ms) · {2}% used', res.latencyMs, res.windows[0].usedPercent));
      } else {
        setError(res.error || t('Quota source test failed.'));
      }
    } catch (err) {
      setError(messageOf(err) || t('Quota source test failed.'));
    } finally {
      setTesting(false);
    }
  };

  const save = async () => {
    if (!canSubmit || saving) return;
    setSaving(true);
    setError('');
    try {
      await onSave(buildSource());
      onClose();
    } catch (err) {
      setError(messageOf(err) || t('Could not save quota source.'));
      setSaving(false);
    }
  };

  return (
    <Dialog
      title={t('Add custom quota source')}
      isOpen
      width={480}
      canDismiss={!saving}
      onClose={onClose}
      error={error || undefined}
      footer={
        <>
          <button type="button" className="kit-button kit-button--outline settings-form__left" disabled={!canSubmit || testing || saving} onClick={() => void runTest()}>
            {testing && <Spinner />}
            {t('Test')}
          </button>
          <button type="button" className="kit-button kit-button--secondary" disabled={saving} onClick={onClose}>
            {t('Cancel')}
          </button>
          <button type="button" className="kit-button kit-button--default" disabled={!canSubmit || saving} onClick={() => void save()}>
            {saving && <Spinner />}
            {t('Save')}
          </button>
        </>
      }
    >
      <div className="settings-form">
        <label className="settings-field">
          <span className="settings-field__label">{t('Name')}</span>
          <input className="kit-input" placeholder={t('Team gateway')} value={name} onChange={e => setName(e.target.value)} />
        </label>
        <label className="settings-field">
          <span className="settings-field__label">{t('Endpoint URL')}</span>
          <input className="kit-input" dir="ltr" placeholder="https://gateway.example.com/v1/quota" value={url} onChange={e => setUrl(e.target.value)} />
        </label>
        <div className="settings-usage__form-row">
          <label className="settings-field">
            <span className="settings-field__label">{t('Auth header')}</span>
            <input className="kit-input" dir="ltr" value={authHeaderName} onChange={e => setAuthHeaderName(e.target.value)} />
          </label>
          <label className="settings-field">
            <span className="settings-field__label">{t('Token (optional)')}</span>
            <input className="kit-input" type="password" dir="ltr" value={authToken} onChange={e => setAuthToken(e.target.value)} />
          </label>
        </div>
        <div className="settings-usage__form-row">
          <label className="settings-field">
            <span className="settings-field__label">{t('Used JSON path')}</span>
            <input className="kit-input" dir="ltr" placeholder="quota.used_percent" value={usedPercentPath} onChange={e => setUsedPercentPath(e.target.value)} />
          </label>
          <label className="settings-field">
            <span className="settings-field__label">{t('Or remaining JSON path')}</span>
            <input className="kit-input" dir="ltr" placeholder="quota.remaining_fraction" value={remainingPercentPath} onChange={e => setRemainingPercentPath(e.target.value)} />
          </label>
        </div>
        <div className="settings-usage__form-row">
          <label className="settings-field">
            <span className="settings-field__label">{t('Resets-at JSON path (optional)')}</span>
            <input className="kit-input" dir="ltr" placeholder="quota.resets_at" value={resetsAtPath} onChange={e => setResetsAtPath(e.target.value)} />
          </label>
          <label className="settings-field">
            <span className="settings-field__label">{t('Value unit')}</span>
            <Select<'percent' | 'fraction'>
              label={t('Value unit')}
              value={unit}
              options={[{value: 'percent', label: t('Percent (0–100)')}, {value: 'fraction', label: t('Fraction (0–1)')}]}
              onChange={setUnit}
            />
          </label>
        </div>
        {testNote ? <p className="settings-usage__quiet">{testNote}</p> : null}
      </div>
    </Dialog>
  );
}

export function PriceOverrideDialog({
  onSave,
  onClose,
}: {
  onSave(override: PriceOverride): Promise<void>;
  onClose(): void;
}) {
  const [provider, setProvider] = useState('');
  const [modelId, setModelId] = useState('');
  const [input, setInput] = useState('');
  const [output, setOutput] = useState('');
  const [cacheRead, setCacheRead] = useState('');
  const [cacheWrite, setCacheWrite] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const inputNum = Number(input);
  const outputNum = Number(output);
  const canSubmit = Boolean(provider.trim() && modelId.trim() && input.trim() && output.trim() && Number.isFinite(inputNum) && inputNum >= 0 && Number.isFinite(outputNum) && outputNum >= 0);

  const save = async () => {
    if (!canSubmit || saving) return;
    setSaving(true);
    setError('');
    try {
      const cr = cacheRead.trim() ? Number(cacheRead) : undefined;
      const cw = cacheWrite.trim() ? Number(cacheWrite) : undefined;
      await onSave({
        provider: provider.trim(),
        modelId: modelId.trim(),
        input: inputNum,
        output: outputNum,
        ...(cr !== undefined && Number.isFinite(cr) && cr >= 0 ? {cacheRead: cr} : {}),
        ...(cw !== undefined && Number.isFinite(cw) && cw >= 0 ? {cacheWrite: cw} : {}),
      });
      onClose();
    } catch (err) {
      setError(messageOf(err) || t('Could not save price override.'));
      setSaving(false);
    }
  };

  return (
    <Dialog
      title={t('Add price override')}
      description={t('US dollars per million tokens for cost calculations.')}
      isOpen
      width={440}
      canDismiss={!saving}
      onClose={onClose}
      error={error || undefined}
      footer={
        <>
          <button type="button" className="kit-button kit-button--secondary" disabled={saving} onClick={onClose}>
            {t('Cancel')}
          </button>
          <button type="button" className="kit-button kit-button--default" disabled={!canSubmit || saving} onClick={() => void save()}>
            {saving && <Spinner />}
            {t('Save')}
          </button>
        </>
      }
    >
      <div className="settings-form">
        <div className="settings-usage__form-row">
          <label className="settings-field">
            <span className="settings-field__label">{t('Provider')}</span>
            <input className="kit-input" dir="ltr" placeholder="anthropic" value={provider} onChange={e => setProvider(e.target.value)} />
          </label>
          <label className="settings-field">
            <span className="settings-field__label">{t('Model ID')}</span>
            <input className="kit-input" dir="ltr" placeholder="claude-sonnet-4-5" value={modelId} onChange={e => setModelId(e.target.value)} />
          </label>
        </div>
        <div className="settings-usage__form-row">
          <label className="settings-field">
            <span className="settings-field__label">{t('Input ($/1M)')}</span>
            <input className="kit-input" dir="ltr" inputMode="decimal" placeholder="3.00" value={input} onChange={e => setInput(e.target.value)} />
          </label>
          <label className="settings-field">
            <span className="settings-field__label">{t('Output ($/1M)')}</span>
            <input className="kit-input" dir="ltr" inputMode="decimal" placeholder="15.00" value={output} onChange={e => setOutput(e.target.value)} />
          </label>
        </div>
        <div className="settings-usage__form-row">
          <label className="settings-field">
            <span className="settings-field__label">{t('Cache read ($/1M)')}</span>
            <input className="kit-input" dir="ltr" inputMode="decimal" placeholder="0.30" value={cacheRead} onChange={e => setCacheRead(e.target.value)} />
          </label>
          <label className="settings-field">
            <span className="settings-field__label">{t('Cache write ($/1M)')}</span>
            <input className="kit-input" dir="ltr" inputMode="decimal" placeholder="3.75" value={cacheWrite} onChange={e => setCacheWrite(e.target.value)} />
          </label>
        </div>
      </div>
    </Dialog>
  );
}

export function ModelAliasDialog({
  onSave,
  onClose,
}: {
  onSave(alias: ModelAlias): Promise<void>;
  onClose(): void;
}) {
  const [alias, setAlias] = useState('');
  const [provider, setProvider] = useState('');
  const [modelId, setModelId] = useState('');
  const [label, setLabel] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const canSubmit = Boolean(alias.trim() && provider.trim() && modelId.trim());

  const save = async () => {
    if (!canSubmit || saving) return;
    setSaving(true);
    setError('');
    try {
      await onSave({
        alias: alias.trim(),
        provider: provider.trim(),
        modelId: modelId.trim(),
        ...(label.trim() ? {label: label.trim()} : {}),
      });
      onClose();
    } catch (err) {
      setError(messageOf(err) || t('Could not save model alias.'));
      setSaving(false);
    }
  };

  return (
    <Dialog
      title={t('Add model alias')}
      description={t('Map a short alias to any provider and model ID.')}
      isOpen
      width={420}
      canDismiss={!saving}
      onClose={onClose}
      error={error || undefined}
      footer={
        <>
          <button type="button" className="kit-button kit-button--secondary" disabled={saving} onClick={onClose}>
            {t('Cancel')}
          </button>
          <button type="button" className="kit-button kit-button--default" disabled={!canSubmit || saving} onClick={() => void save()}>
            {saving && <Spinner />}
            {t('Save')}
          </button>
        </>
      }
    >
      <div className="settings-form">
        <label className="settings-field">
          <span className="settings-field__label">{t('Alias')}</span>
          <input className="kit-input" dir="ltr" placeholder="fast" value={alias} onChange={e => setAlias(e.target.value)} />
        </label>
        <div className="settings-usage__form-row">
          <label className="settings-field">
            <span className="settings-field__label">{t('Provider')}</span>
            <input className="kit-input" dir="ltr" placeholder="anthropic" value={provider} onChange={e => setProvider(e.target.value)} />
          </label>
          <label className="settings-field">
            <span className="settings-field__label">{t('Model ID')}</span>
            <input className="kit-input" dir="ltr" placeholder="claude-haiku-4-5" value={modelId} onChange={e => setModelId(e.target.value)} />
          </label>
        </div>
        <label className="settings-field">
          <span className="settings-field__label">{t('Display label (optional)')}</span>
          <input className="kit-input" placeholder={t('Fast coding')} value={label} onChange={e => setLabel(e.target.value)} />
        </label>
      </div>
    </Dialog>
  );
}
