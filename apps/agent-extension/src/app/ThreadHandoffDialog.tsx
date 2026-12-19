// Continue Thread on Another Machine (ThreadHandoff) dialog:
// Bundles conversation history + git bundle + uncommitted/untracked changes (<= 50 MiB),
// transfers over Aux's sealed Remote Control peer channel or multiplexed SSH, and offers
// 1-click Undo rollback on both sender and receiver.
import {Undo2} from 'lucide-react';
import {useEffect, useState} from 'react';
import {Dialog, Select, Spinner} from '../settings/kit/Kit.tsx';
import {messageOf} from '../settings/toasts.ts';
import {t} from '../strings/t.ts';
import type {ChatRowEnv} from './env.ts';

export interface HandoffTargetOption {
  id: string;
  kind: 'paired-host' | 'ssh';
  name: string;
  detail?: string;
  available: boolean;
  route?: 'lan' | 'tailscale' | 'relay' | 'ssh';
}

interface PreparedHandoff {
  sessionId: string;
  title: string;
  messageCount: number;
  hasGitRepo: boolean;
  branch?: string | null;
  head?: string | null;
  dirtyCount: number;
  untrackedCount: number;
  estimatedBytes: number;
  maxBytes: number;
  withinLimit: boolean;
}

interface CompletedHandoff {
  handoffId: string;
  targetName: string;
  bytesTransferred: number;
  remotePath?: string;
  canRollback: boolean;
}

const keyOf = (target: HandoffTargetOption) => `${target.kind}:${target.id}`;
/** The first destination that can be reached, else the first one. */
const firstKey = (targets: readonly HandoffTargetOption[]) => {
  const target = targets.find(item => item.available) ?? targets[0];
  return target ? keyOf(target) : '';
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function ThreadHandoffDialog({env, sessionId, targets, onClose, onChanged}: {
  env: ChatRowEnv;
  sessionId: string;
  targets: readonly HandoffTargetOption[];
  onClose(): void;
  onChanged(): void;
}) {
  const [selectedKey, setSelectedKey] = useState(() => firstKey(targets));
  const [includeWorkingTree, setIncludeWorkingTree] = useState(true);
  const [remotePath, setRemotePath] = useState('');
  const [prepared, setPrepared] = useState<PreparedHandoff>();
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [rollingBack, setRollingBack] = useState(false);
  const [completed, setCompleted] = useState<CompletedHandoff>();
  const [failure, setFailure] = useState('');

  const selectedTarget = targets.find(item => keyOf(item) === selectedKey);
  // A destination that leaves the list hands the choice to the first reachable one.
  useEffect(() => {
    if (!selectedTarget) setSelectedKey(firstKey(targets));
  }, [targets, selectedTarget]);
  const isUnavailable = selectedTarget ? !selectedTarget.available : false;

  useEffect(() => {
    let active = true;
    setLoading(true);
    setFailure('');
    void env.daemon.query('chats.prepareHandoff', {
      accountId: Number(env.accountId),
      sessionId,
      includeWorkingTree,
    }).then(
      reply => { if (active) { setPrepared(reply as PreparedHandoff); setLoading(false); } },
      error => { if (active) { setFailure(messageOf(error) || t('Could not inspect this chat for handoff.')); setLoading(false); } },
    );
    return () => { active = false; };
  }, [env.daemon, env.accountId, sessionId, includeWorkingTree]);

  const send = async () => {
    if (!selectedTarget || !selectedTarget.available || sending || (prepared && !prepared.withinLimit)) return;
    setSending(true);
    setFailure('');
    try {
      const reply = (await env.daemon.mutate('chats.sendHandoff', {
        accountId: Number(env.accountId),
        sessionId,
        targetKind: selectedTarget.kind,
        targetId: selectedTarget.id,
        includeWorkingTree,
        ...(selectedTarget.kind === 'ssh' && remotePath.trim() ? {remotePath: remotePath.trim()} : {}),
      })) as CompletedHandoff;
      setCompleted(reply);
      onChanged();
    } catch (error) {
      setFailure(messageOf(error) || t('Could not transfer this chat.'));
    } finally {
      setSending(false);
    }
  };

  const undo = async () => {
    if (!completed?.canRollback || rollingBack) return;
    setRollingBack(true);
    setFailure('');
    try {
      await env.daemon.mutate('chats.rollbackHandoff', {
        accountId: Number(env.accountId),
        handoffId: completed.handoffId,
      });
      env.toaster.show({kind: 'success', title: t('Handoff undone on both machines.')});
      onChanged();
      onClose();
    } catch (error) {
      setFailure(messageOf(error) || t('Could not undo handoff.'));
      setRollingBack(false);
    }
  };

  const busy = sending || rollingBack;
  const overLimit = prepared ? !prepared.withinLimit : false;

  return (
    <Dialog
      title={t('Continue on another machine')}
      isOpen
      width={460}
      canDismiss={!busy}
      onClose={onClose}
      error={failure || (overLimit ? t('Bundle exceeds the 50 MB limit ({1}). Uncheck uncommitted changes or commit large files first.', formatBytes(prepared!.estimatedBytes)) : undefined)}
      footer={completed ? (
        <>
          {completed.canRollback ? (
            <button type="button" className="kit-button kit-button--outline settings-form__left" disabled={rollingBack} onClick={() => void undo()}>
              {rollingBack ? <Spinner /> : <Undo2 size={14} strokeWidth={1.75} aria-hidden />}
              {t('Undo handoff')}
            </button>
          ) : null}
          <button type="button" className="kit-button kit-button--default" disabled={rollingBack} onClick={onClose}>
            {t('Done')}
          </button>
        </>
      ) : (
        <>
          <button type="button" className="kit-button kit-button--secondary" disabled={busy} onClick={onClose}>
            {t('Cancel')}
          </button>
          <button type="button" className="kit-button kit-button--default" disabled={busy || loading || !selectedTarget || isUnavailable || overLimit} onClick={() => void send()}>
            {sending ? <Spinner /> : null}
            {selectedTarget ? t('Continue on {1}', selectedTarget.name) : t('Transfer')}
          </button>
        </>
      )}
    >
      {completed ? (
        <div className="settings-remote__box">
          <div className="settings-remote__text">
            <p role="status">{t('Transferred to {1} ({2}).', completed.targetName, formatBytes(completed.bytesTransferred))}</p>
            {completed.remotePath ? <p dir="ltr">{completed.remotePath}</p> : null}
            {completed.canRollback ? null : <p>{t('Rollback is not available for this transfer.')}</p>}
          </div>
        </div>
      ) : (
        <div className="settings-form">
          <label className="settings-field">
            <span>{t('Destination')}</span>
            <Select
              label={t('Destination')}
              value={selectedKey}
              isDisabled={busy || targets.length === 0}
              options={targets.map(item => {
                const label = item.detail ? `${item.name} · ${item.detail}` : item.name;
                return {value: keyOf(item), label: item.available ? label : `${label} · ${t('Unavailable')}`};
              })}
              onChange={setSelectedKey}
            />
          </label>
          {isUnavailable ? <p className="settings-row__description" role="status">{t('This destination is currently unreachable.')}</p> : null}
          {selectedTarget?.kind === 'ssh' ? (
            <label className="settings-field">
              <span>{t('Remote folder')}</span>
              <input
                className="kit-input"
                dir="ltr"
                aria-label={t('Remote folder')}
                placeholder={t('Uses host default folder if empty')}
                disabled={busy}
                value={remotePath}
                onChange={event => setRemotePath(event.target.value)}
              />
            </label>
          ) : null}
          {prepared ? (
            <div className="settings-remote__box">
              <div className="settings-remote__text">
                <p>
                  {prepared.hasGitRepo
                    ? t('{1} · {2} · {3} changed, {4} untracked', prepared.messageCount === 1 ? t('1 message') : t('{1} messages', prepared.messageCount), `\u2066${prepared.branch || t('detached')}\u2069`, prepared.dirtyCount, prepared.untrackedCount)
                    : (prepared.messageCount === 1 ? t('1 message') : t('{1} messages', prepared.messageCount))}
                </p>
                <p>{t('Bundle size: {1} of 50 MB max', formatBytes(prepared.estimatedBytes))}</p>
              </div>
            </div>
          ) : loading ? (
            <p className="settings-row__description">{t('Preparing handoff bundle…')}</p>
          ) : null}
          {prepared?.hasGitRepo ? (
            <label className="handoff-checkbox">
              <input
                type="checkbox"
                checked={includeWorkingTree}
                disabled={busy}
                onChange={event => setIncludeWorkingTree(event.target.checked)}
              />
              <span>{t('Include git commits, uncommitted edits, and untracked files')}</span>
            </label>
          ) : null}
        </div>
      )}
    </Dialog>
  );
}
