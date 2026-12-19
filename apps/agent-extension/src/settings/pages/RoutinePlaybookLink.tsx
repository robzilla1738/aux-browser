// Zero-clutter Fast Action ($0) binding for Routines inside RoutineDialog.
// Invisible (0 pixels) when no compiled Playbooks exist and the routine has no linked Playbook.
import {useEffect, useState} from 'react';
import type {Env} from '../env.ts';
import {Select, Switch} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';
import type {CompiledPlaybook, ParamValue, RoutinePlaybookLink} from '../../platform/playbooks.ts';
import {t} from '../../strings/t.ts';

export function RoutinePlaybookLinkPicker({
  env,
  routineId,
  disabled,
}: {
  env: Env;
  routineId: string;
  disabled: boolean;
}) {
  const {daemon} = env;
  const [playbooks, setPlaybooks] = useState<CompiledPlaybook[]>();
  const [link, setLink] = useState<RoutinePlaybookLink | null>(null);
  const [selectedId, setSelectedId] = useState<string>('');
  const [paramValues, setParamValues] = useState<Record<string, string>>({});
  const [selfHeal, setSelfHeal] = useState(true);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState('');

  useEffect(() => {
    let active = true;
    void daemon.binding().then(async ({accountId}) => {
      const [list, current] = await Promise.all([
        daemon.query('playbooks.list', {accountId}).catch(() => []) as Promise<CompiledPlaybook[]>,
        daemon.query('routines.playbookLink', {accountId, routineId}).catch(() => null) as Promise<RoutinePlaybookLink | null>,
      ]);
      if (!active) return;
      setPlaybooks(list);
      setLink(current);
      setSelectedId(current?.playbookId ?? '');
      setSelfHeal(current?.selfHeal !== false);
      if (current?.params) {
        setParamValues(Object.fromEntries(Object.entries(current.params).map(([k, v]) => [k, String(v)])));
      }
    });
    return () => { active = false; };
  }, [daemon, routineId]);

  if (!playbooks || (!playbooks.length && !link)) return null;

  const chosen = playbooks.find(item => item.id === selectedId);
  const off = disabled || pending;

  const apply = async (remove = false) => {
    setPending(true);
    setFailure('');
    try {
      const {accountId} = await daemon.binding();
      let payload: RoutinePlaybookLink | null = null;
      if (!remove && selectedId) {
        const params: Record<string, ParamValue> = {};
        for (const param of chosen?.params ?? []) {
          const raw = (paramValues[param.name] ?? '').trim();
          if (!raw) continue;
          if (param.type === 'number') params[param.name] = Number(raw);
          else if (param.type === 'boolean') params[param.name] = raw === 'true' || raw === '1';
          else params[param.name] = raw;
        }
        payload = {
          playbookId: selectedId,
          ...(Object.keys(params).length ? {params} : {}),
          selfHeal,
        };
      }
      const saved = (await daemon.mutate('routines.setPlaybookLink', {accountId, routineId, link: payload})) as RoutinePlaybookLink | null;
      setLink(saved);
      if (!saved) {
        setSelectedId('');
        setParamValues({});
      }
    } catch (error) {
      setFailure(messageOf(error) || t('Could not update fast action link.'));
    } finally {
      setPending(false);
    }
  };

  return (
    <details className="settings-github-trigger">
      <summary className="kit-button kit-button--ghost kit-button--sm">
        {t('Fast action ($0)')}{link ? ` · ${link.playbookName ?? t('Linked')}` : ''}
      </summary>
      <div className="settings-bordered">
        <p className="settings-row__description">{t('Run a compiled Playbook directly on schedule for 0 LLM tokens, waking a model only if a step needs repair.')}</p>
        <label className="settings-row__line">
          <span>{t('Playbook')}</span>
          <Select
            label={t('Playbook')}
            value={selectedId || undefined}
            placeholder={t('Choose a playbook')}
            isDisabled={off}
            options={playbooks.map(item => ({value: item.id, label: item.name}))}
            onChange={id => {
              setSelectedId(id);
              const next = playbooks.find(item => item.id === id);
              setParamValues(Object.fromEntries((next?.params ?? []).map(p => [p.name, p.defaultValue !== undefined ? String(p.defaultValue) : ''])));
            }}
          />
        </label>
        {chosen?.params.map(param => (
          <label key={param.name} className="settings-row__line">
            <span>{param.label}</span>
            <input
              className="kit-input"
              aria-label={param.label}
              disabled={off}
              placeholder={param.defaultValue !== undefined ? String(param.defaultValue) : param.name}
              value={paramValues[param.name] ?? ''}
              onChange={event => setParamValues(prev => ({...prev, [param.name]: event.target.value}))}
            />
          </label>
        ))}
        {selectedId ? (
          <label className="settings-row__line">
            <span>{t('Self-heal broken steps')}</span>
            <Switch label={t('Self-heal broken steps')} isOn={selfHeal} isDisabled={off} onChange={setSelfHeal} />
          </label>
        ) : null}
        <div className="settings-buttons">
          {link ? (
            <button type="button" className="kit-button kit-button--ghost kit-button--sm" disabled={off} onClick={() => void apply(true)}>
              {t('Unlink')}
            </button>
          ) : null}
          <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={off || !selectedId} onClick={() => void apply(false)}>
            {t('Apply fast action')}
          </button>
        </div>
        {failure ? <p className="settings-row__description" role="alert">{failure}</p> : null}
      </div>
    </details>
  );
}
