import {useState} from 'react';
import type {AvailableModel} from '../chat/composer/models.ts';
import {Dialog, Select, Spinner} from '../settings/kit/Kit.tsx';
import {messageOf} from '../settings/toasts.ts';
import {t} from '../strings/t.ts';
import {modelOptions} from './Members.tsx';
import {channelsOf, workerNameProblem} from './model.ts';
import type {AddMemberInput, SwarmMember, WorkspaceMode} from './types.ts';

const SAME = '';
/** The most channels one member may be put in at once (the daemon's limit). */
const MOST_CHANNELS = 16;

export function AddWorkerDialog({members, models, onAdd, onClose}: {members: readonly SwarmMember[]; models: readonly AvailableModel[] | undefined; onAdd(input: AddMemberInput): Promise<void>; onClose(): void}) {
  const [name, setName] = useState('');
  const [brief, setBrief] = useState('');
  const [model, setModel] = useState(SAME);
  const [workspace, setWorkspace] = useState<WorkspaceMode>('inherit');
  const [fork, setFork] = useState('');
  const [channels, setChannels] = useState('');
  const [isBusy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const live = members.filter(each => each.state !== 'killed').map(each => each.name);
  const forks = [...new Set(['coordinator', ...live])];
  const chosenChannels = channelsOf(channels);
  const problem = !name ? undefined
    : workerNameProblem(name) ?? (members.some(each => each.name === name) ? t('A member is already named {1}.', name) : undefined);
  const channelProblem = chosenChannels.length > MOST_CHANNELS ? t('Put a worker in at most {1} channels.', MOST_CHANNELS) : undefined;
  const isReady = Boolean(name) && !problem && brief.trim() !== '' && !channelProblem && !isBusy;
  const change = <Value,>(set: (value: Value) => void) => (value: Value) => (set(value), setFailure(''));

  const add = async () => {
    if (!isReady) return;
    const [provider = '', modelId = ''] = model.split('\n');
    setBusy(true);
    try {
      await onAdd({name, brief: brief.trim(), workspace, channels: chosenChannels, ...(provider && modelId ? {provider, model: modelId} : {}), ...(fork ? {fork} : {})});
      onClose();
    } catch (error) {
      setFailure(messageOf(error) || t('Couldn’t add the worker.'));
      setBusy(false);
    }
  };

  return (
    <Dialog title={t('Add worker')} isOpen width={480} canDismiss={!isBusy} onClose={onClose} error={failure || problem || channelProblem}
      why={!name || !brief.trim() ? t('Name the worker and give it a brief.') : undefined}
      footer={<>
        <button type="button" className="kit-button kit-button--secondary" disabled={isBusy} onClick={onClose}>{t('Cancel')}</button>
        <button type="button" className="kit-button kit-button--default" disabled={!isReady} aria-busy={isBusy || undefined} onClick={() => void add()}>
          {isBusy ? <Spinner /> : null}{t('Add worker')}
        </button>
      </>}>
      <div className="settings-form settings-form--tight">
        <label className="settings-field">
          <span>{t('Name')}</span>
          <input className="kit-input" dir="ltr" autoFocus autoComplete="off" spellCheck={false} maxLength={24} placeholder={t('reviewer')} disabled={isBusy}
            aria-invalid={problem ? true : undefined} value={name} onChange={event => change(setName)(event.target.value.toLowerCase())}
            onKeyDown={event => (event.key === 'Enter' && !event.nativeEvent.isComposing ? void add() : undefined)} />
        </label>
        <label className="settings-field">
          <span>{t('Brief')}</span>
          <textarea className="kit-input settings-textarea" rows={4} maxLength={65536} placeholder={t('What this worker does, and what it hands back')} disabled={isBusy}
            value={brief} onChange={event => change(setBrief)(event.target.value)} />
        </label>
        <div className="settings-field">
          <span>{t('Model')}</span>
          <Select label={t('Model')} value={model} isDisabled={isBusy} options={[{value: SAME, label: t('Same as coordinator')}, ...modelOptions(models)]} onChange={change(setModel)} />
        </div>
        <div className="settings-field">
          <span>{t('Workspace')}</span>
          <Select<WorkspaceMode> label={t('Workspace')} value={workspace} isDisabled={isBusy} onChange={change(setWorkspace)}
            options={[{value: 'inherit', label: t('Inherit workspace')}, {value: 'share', label: t('Shared working copy')}, {value: 'branch', label: t('Isolated clone')}]} />
        </div>
        <div className="settings-field">
          <span>{t('Fork from')}</span>
          <Select label={t('Fork from')} value={fork} isDisabled={isBusy} onChange={change(setFork)}
            options={[{value: '', label: t('Start fresh')}, ...forks.map(each => ({value: each, label: each}))]} />
        </div>
        <label className="settings-field">
          <span>{t('Channels')}</span>
          <input className="kit-input" dir="ltr" autoComplete="off" spellCheck={false} placeholder={t('parsing, review')} disabled={isBusy}
            aria-invalid={channelProblem ? true : undefined} value={channels} onChange={event => change(setChannels)(event.target.value)} />
        </label>
      </div>
    </Dialog>
  );
}
