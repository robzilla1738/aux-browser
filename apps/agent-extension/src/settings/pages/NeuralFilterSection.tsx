// On-device Neural Web Filter ("Semantic Adblock") Settings section under Security & Privacy.
// Manages global and per-Space mute rules; strictly local (0 network/API calls).
import {Trash2} from 'lucide-react';
import {useEffect, useState, type FormEvent} from 'react';
import type {Env} from '../env.ts';
import {Group, Row, Section, Select, Switch} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';
import {t} from '../../strings/t.ts';
import './neural-filter.css';

export type NeuralSensitivity = 'relaxed' | 'balanced' | 'strict';
export interface NeuralRuleItem {
  id: string;
  text: string;
  label: string;
  scope: 'global' | 'space';
  spaceId?: string;
  enabled: boolean;
  hasEmbedding: boolean;
}
export interface NeuralFilterViewState {
  enabled: boolean;
  sensitivity: NeuralSensitivity;
  rules: NeuralRuleItem[];
  totalRules: number;
  engineAvailable: boolean;
  engineError?: string;
}

interface ListedSpace {
  spaceId: string;
  name?: string;
  title?: string;
}

const GLOBAL_SCOPE = '__global__';

const SENSITIVITY_OPTIONS: readonly {value: NeuralSensitivity; label: string}[] = [
  {value: 'relaxed', label: t('Focused')},
  {value: 'balanced', label: t('Balanced')},
  {value: 'strict', label: t('Broad')},
];

const notifyWorker = () => {
  const runtime = (globalThis as {chrome?: {runtime?: {sendMessage?(message: object): Promise<unknown>}}}).chrome?.runtime;
  void runtime?.sendMessage?.({type: 'neural-filter:sync-settings'})?.catch(() => undefined);
};

export function NeuralFilterSection({env}: {env: Env}) {
  const {daemon, toaster} = env;
  const [state, setState] = useState<NeuralFilterViewState>();
  const [spaces, setSpaces] = useState<ListedSpace[]>([]);
  const [draft, setDraft] = useState('');
  const [scopeChoice, setScopeChoice] = useState<string>(GLOBAL_SCOPE);
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set());

  const load = async () => {
    try {
      const {accountId} = await daemon.binding();
      const [nextState, listedSpaces] = await Promise.all([
        daemon.query('neuralFilter.getState', {accountId}) as Promise<NeuralFilterViewState>,
        daemon.query('spaces.list', {accountId}).catch(() => undefined) as Promise<{spaces?: ListedSpace[]} | undefined>,
      ]);
      setState(nextState);
      if (Array.isArray(listedSpaces?.spaces)) setSpaces(listedSpaces.spaces);
    } catch {
      // Daemon offline: section stays quiet until daemon is reachable.
    }
  };

  useEffect(() => {
    void load();
  }, [env.accountId]);

  const mutateControl = async (key: string, work: (accountId: number) => Promise<unknown>, failureMessage: string) => {
    if (busyKeys.has(key)) return;
    setBusyKeys(prev => new Set(prev).add(key));
    try {
      const {accountId} = await daemon.binding();
      await work(accountId);
      await load();
      notifyWorker();
    } catch (error) {
      toaster.show({kind: 'error', title: messageOf(error) || failureMessage});
    } finally {
      setBusyKeys(prev => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  };

  const addRule = (event: FormEvent) => {
    event.preventDefault();
    const text = draft.trim();
    if (!text) return;
    const isSpace = scopeChoice !== GLOBAL_SCOPE;
    void mutateControl('add', async accountId => {
      await daemon.mutate('neuralFilter.addRule', {
        accountId,
        text,
        scope: isSpace ? 'space' : 'global',
        ...(isSpace ? {spaceId: scopeChoice} : {}),
      });
      setDraft('');
    }, t('Couldn’t add mute rule.'));
  };

  const spaceNameOf = (spaceId: string | undefined) => {
    if (!spaceId) return t('All Spaces');
    const found = spaces.find(space => space.spaceId === spaceId);
    return found?.name || found?.title || spaceId;
  };

  const scopeOptions = [
    {value: GLOBAL_SCOPE, label: t('All Spaces')},
    ...spaces.map(space => ({value: space.spaceId, label: space.name || space.title || space.spaceId})),
  ];

  const isEnabled = state?.enabled ?? true;
  const rules = state?.rules ?? [];
  const isAdding = busyKeys.has('add');

  return (
    <Section title={t('Content filters')}>
      <Group>
        <Row
          title={t('Mute topics on device')}
          description={
            isEnabled && state?.engineAvailable === false
              ? (state.engineError ? `${t('Filtering unavailable')} — ${state.engineError}` : t('Filtering unavailable'))
              : t('Collapse matching posts. Runs on this Mac.')
          }
        >
          <Switch
            label={t('Mute topics on device')}
            isOn={isEnabled}
            isDisabled={!state || busyKeys.has('enabled')}
            onChange={next => void mutateControl('enabled', accountId => daemon.mutate('neuralFilter.setEnabled', {accountId, enabled: next}), t('Couldn’t update content filter.'))}
          />
        </Row>
        {isEnabled ? (
          <>
            <Row
              title={t('Match sensitivity')}
              description={t('How closely a post must match a mute rule before collapsing.')}
            >
              <Select
                label={t('Match sensitivity')}
                value={state?.sensitivity ?? 'balanced'}
                options={SENSITIVITY_OPTIONS}
                isDisabled={!state || busyKeys.has('sensitivity')}
                onChange={next => void mutateControl('sensitivity', accountId => daemon.mutate('neuralFilter.setSensitivity', {accountId, sensitivity: next}), t('Couldn’t update match sensitivity.'))}
              />
            </Row>
            <div className="settings-row settings-row--stacked">
              <form className="neural-filter-composer" onSubmit={addRule}>
                <input
                  type="text"
                  className="kit-input neural-filter-composer__input"
                  value={draft}
                  placeholder={t('Topic to mute, like Dune spoilers')}
                  aria-label={t('New mute rule')}
                  disabled={!state || isAdding}
                  onChange={event => setDraft(event.target.value)}
                />
                {spaces.length > 0 ? (
                  <Select
                    label={t('Rule scope')}
                    value={scopeChoice}
                    options={scopeOptions}
                    isDisabled={!state || isAdding}
                    onChange={setScopeChoice}
                  />
                ) : null}
                <button
                  type="submit"
                  className="kit-button kit-button--default"
                  disabled={!state || isAdding || !draft.trim()}
                >
                  {t('Add')}
                </button>
              </form>
            </div>
            {rules.map(rule => {
              const displayLabel = rule.label || rule.text;
              const rowBusy = busyKeys.has(rule.id);
              return (
                <div key={rule.id} className="settings-row neural-filter-rule">
                  <div className="settings-row__label">
                    <span
                      className="settings-row__title"
                      title={rule.text !== displayLabel ? rule.text : undefined}
                    >
                      {displayLabel}
                    </span>
                    <span className="settings-row__description">
                      {rule.scope === 'space' ? spaceNameOf(rule.spaceId) : t('All Spaces')}
                    </span>
                  </div>
                  <div className="settings-row__control neural-filter-rule__actions">
                    <Switch
                      label={displayLabel}
                      isOn={rule.enabled}
                      isDisabled={rowBusy}
                      onChange={next => void mutateControl(rule.id, accountId => daemon.mutate('neuralFilter.updateRule', {accountId, id: rule.id, enabled: next}), t('Couldn’t update mute rule.'))}
                    />
                    <button
                      type="button"
                      className="kit-button kit-button--ghost kit-button--icon-sm"
                      aria-label={t('Remove {1}', displayLabel)}
                      disabled={rowBusy}
                      onClick={() => void mutateControl(rule.id, accountId => daemon.mutate('neuralFilter.removeRule', {accountId, id: rule.id}), t('Couldn’t remove mute rule.'))}
                    >
                      <Trash2 size={15} strokeWidth={1.75} aria-hidden />
                    </button>
                  </div>
                </div>
              );
            })}
          </>
        ) : null}
      </Group>
    </Section>
  );
}
