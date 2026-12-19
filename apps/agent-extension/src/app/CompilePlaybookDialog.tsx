// "Compile to Fast Action" modal opened from a completed chat's header ⋯ menu or Summary.
// Lets the user name the macro, tweak detected named parameters & defaults, inspect the
// extracted deterministic steps, save for $0-token execution, and immediately see how to run it
// (or run it right away).
import '../settings/playbooks.css';
import {CheckCircle2, FileText, Globe, Monitor, Play, Terminal, Zap} from 'lucide-react';
import {useState} from 'react';
import {Dialog, Spinner} from '../settings/kit/Kit.tsx';
import {messageOf} from '../settings/toasts.ts';
import type {ChatRowEnv} from './env.ts';
import {
  formatDurationMs,
  requiredMissingParams,
  type ChatCompilePreview,
  type CompiledPlaybook,
  type CompiledStep,
  type PlaybookParam,
  type PlaybookRunResult,
} from '../platform/playbooks.ts';
import {t} from '../strings/t.ts';

function StepIcon({domain}: {domain: CompiledStep['domain']}) {
  const props = {size: 14, strokeWidth: 1.75, className: 'playbooks-step__icon', 'aria-hidden': true as const};
  if (domain === 'browser') return <Globe {...props} />;
  if (domain === 'mac') return <Monitor {...props} />;
  if (domain === 'shell') return <Terminal {...props} />;
  return <FileText {...props} />;
}

export function CompilePlaybookDialog({
  env,
  sessionId,
  preview,
  onClose,
  onCompiled,
}: {
  env: ChatRowEnv;
  sessionId: string;
  preview: ChatCompilePreview;
  onClose(): void;
  onCompiled?(playbook: CompiledPlaybook): void;
}) {
  const draft = preview.draft!;
  const [name, setName] = useState(draft.name);
  const [description, setDescription] = useState(draft.description);
  const [params, setParams] = useState<PlaybookParam[]>(() => draft.params.map(param => ({...param})));
  const [saving, setSaving] = useState(false);
  const [savedPlaybook, setSavedPlaybook] = useState<CompiledPlaybook>();
  const [runningNow, setRunningNow] = useState(false);
  const [error, setError] = useState('');

  const save = async () => {
    const cleanName = name.trim();
    if (!cleanName) return;
    setSaving(true);
    setError('');
    try {
      const saved = (await env.daemon.mutate('playbooks.compileFromChat', {
        accountId: Number(env.accountId),
        sessionId,
        name: cleanName,
        ...(description.trim() ? {description: description.trim()} : {}),
        params,
      })) as CompiledPlaybook;
      env.toaster.show({
        kind: 'success',
        title: t('Saved fast action “{1}”', saved.name),
        description: t('Press ⌘K or ⌘T and type its name to run it anytime.'),
      });
      onCompiled?.(saved);
      setSavedPlaybook(saved);
    } catch (failure) {
      setError(messageOf(failure) || t('Could not compile fast action.'));
    } finally {
      setSaving(false);
    }
  };

  const runSavedNow = async () => {
    if (!savedPlaybook) return;
    setRunningNow(true);
    setError('');
    try {
      const result = (await env.daemon.mutate('playbooks.run', {
        accountId: Number(env.accountId),
        id: savedPlaybook.id,
      })) as PlaybookRunResult;
      if (!result.ok) {
        setError(result.error || t('Unable to run the fast action.'));
        return;
      }
      const elapsed = formatDurationMs(result.durationMs);
      env.toaster.show({
        kind: 'success',
        title: t('Ran {1}', result.playbookName),
        description: result.steps.length === 1
          ? t('1 step · {1} · 0 LLM tokens', elapsed)
          : t('{1} steps · {2} · 0 LLM tokens', result.steps.length, elapsed),
      });
      onClose();
    } catch (failure) {
      setError(messageOf(failure) || t('Unable to run the fast action.'));
    } finally {
      setRunningNow(false);
    }
  };

  if (savedPlaybook) {
    const canRunImmediately = requiredMissingParams(savedPlaybook).length === 0;
    return (
      <Dialog
        title={t('Fast Action saved')}
        description={t('“{1}” is ready to run anytime for $0 tokens.', savedPlaybook.name)}
        isOpen
        width={480}
        canDismiss={!runningNow}
        onClose={onClose}
        error={error}
        footer={
          <>
            <button type="button" className="kit-button kit-button--secondary" disabled={runningNow} onClick={onClose}>
              {t('Done')}
            </button>
            {canRunImmediately ? (
              <button type="button" className="kit-button kit-button--default" disabled={runningNow} onClick={() => void runSavedNow()}>
                {runningNow ? <Spinner /> : <Play size={14} strokeWidth={1.75} aria-hidden />}
                {runningNow ? t('Running…') : t('Run now')}
              </button>
            ) : null}
          </>
        }
      >
        <div className="playbooks-saved">
          <div className="playbooks-saved__banner" role="status">
            <CheckCircle2 size={16} strokeWidth={1.75} aria-hidden />
            <span>{t('How to run this Fast Action')}</span>
          </div>
          <ul className="playbooks-invoke-list">
            <li className="playbooks-invoke-item">
              <span className="playbooks-invoke-item__title">{t('Command Bar (⌘K or ⌘T)')}</span>
              <span className="playbooks-invoke-item__detail">{t('Type “{1}” or “fast action”, select it, and press Return to run.', savedPlaybook.name)}</span>
            </li>
            <li className="playbooks-invoke-item">
              <span className="playbooks-invoke-item__title">{t('Settings › Experiments › Playbooks')}</span>
              <span className="playbooks-invoke-item__detail">{t('View all saved Fast Actions, click Run, or forget ones you no longer need.')}</span>
            </li>
            <li className="playbooks-invoke-item">
              <span className="playbooks-invoke-item__title">{t('Mini, Routines, iPhone & CLI')}</span>
              <span className="playbooks-invoke-item__detail">{t('Search by name in Mini (⌃Space), attach to a Routine, or run `aux run {1}`.', savedPlaybook.slug)}</span>
            </li>
          </ul>
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog
      title={t('Compile to Fast Action')}
      description={t('Replay these verified steps for $0 tokens — run anytime by name from ⌘K, ⌘T, Mini, Routines, or Settings.')}
      isOpen
      width={480}
      canDismiss={!saving}
      onClose={onClose}
      error={error}
      footer={
        <>
          <button type="button" className="kit-button kit-button--secondary" disabled={saving} onClick={onClose}>
            {t('Cancel')}
          </button>
          <button type="button" className="kit-button kit-button--default" disabled={saving || !name.trim()} onClick={() => void save()}>
            {saving ? <Spinner /> : <Zap size={14} strokeWidth={1.75} aria-hidden />}
            {saving ? t('Saving…') : t('Save Fast Action')}
          </button>
        </>
      }
    >
      <div className="settings-form">
        <label className="settings-field">
          <span>{t('Name')}</span>
          <input
            className="kit-input"
            aria-label={t('Fast action name')}
            autoFocus
            disabled={saving}
            value={name}
            onChange={event => setName(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing && name.trim() && !saving) {
                event.preventDefault();
                void save();
              }
            }}
          />
        </label>
        <label className="settings-field">
          <span>{t('Description')}</span>
          <input
            className="kit-input"
            aria-label={t('Description')}
            disabled={saving}
            value={description}
            onChange={event => setDescription(event.target.value)}
          />
        </label>
        {params.length > 0 ? (
          <div className="settings-field">
            <span>{t('Detected inputs')}</span>
            <div className="playbooks-params">
              {params.map((param, index) => (
                <div key={param.name} className="playbooks-param-row">
                  <div className="playbooks-param-row__label">
                    <span className="playbooks-param-row__name">{param.label}</span>
                    <span className="playbooks-param-row__key">{`{{${param.name}}}`}</span>
                  </div>
                  <input
                    className="kit-input"
                    aria-label={t('Default for {1}', param.label)}
                    placeholder={t('Default value')}
                    disabled={saving}
                    value={param.defaultValue !== undefined ? String(param.defaultValue) : ''}
                    onChange={event => {
                      const raw = event.target.value;
                      setParams(prev => prev.map((entry, at) => {
                        if (at !== index) return entry;
                        if (!raw) return {...entry, defaultValue: undefined, required: true};
                        const coerced = entry.type === 'number' && Number.isFinite(Number(raw))
                          ? Number(raw)
                          : entry.type === 'boolean' && (raw === 'true' || raw === 'false')
                            ? raw === 'true'
                            : raw;
                        return {...entry, defaultValue: coerced, required: false};
                      }));
                    }}
                  />
                  <span className="playbooks-badge">{param.kind ?? param.type}</span>
                </div>
              ))}
            </div>
          </div>
        ) : null}
        <div className="settings-field">
          <span>{draft.steps.length === 1 ? t('1 compiled step') : t('{1} compiled steps', draft.steps.length)}</span>
          <ol className="playbooks-steps">
            {draft.steps.map((step, index) => (
              <li key={`${index}-${step.intent}`} className="playbooks-step">
                <span className="playbooks-step__num">{index + 1}.</span>
                <StepIcon domain={step.domain} />
                <span className="playbooks-step__intent" title={step.intent}>{step.intent}</span>
              </li>
            ))}
          </ol>
        </div>
      </div>
    </Dialog>
  );
}
