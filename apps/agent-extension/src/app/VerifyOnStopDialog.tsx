import {useEffect, useState} from 'react';
import {Dialog, Group, Row, Spinner, Switch} from '../settings/kit/Kit.tsx';
import {messageOf} from '../settings/toasts.ts';
import {t} from '../strings/t.ts';
import type {Env} from '../settings/env.ts';

type VerifyConfig = {
  enabled: boolean;
  commands?: string[];
  autoDetect?: boolean;
  timeoutMs?: number;
  runOnReadOnly?: boolean;
};

type VerifyGetReply = {
  effective: VerifyConfig;
  chat?: VerifyConfig;
  project?: VerifyConfig;
  detectedCommands: string[];
};

const MAX_COMMANDS = 12;
const DEFAULT_TIMEOUT_MS = 120_000;
const MIN_TIMEOUT_S = 5;
const MAX_TIMEOUT_S = 900;

export function VerifyOnStopDialog({
  env,
  sessionId,
  projectId,
  scopeLabel,
  onClose,
}: {
  env: Pick<Env, 'daemon' | 'toaster'>;
  sessionId?: string | undefined;
  projectId?: string | undefined;
  scopeLabel: string;
  onClose(): void;
}) {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [commandsText, setCommandsText] = useState('');
  const [autoDetect, setAutoDetect] = useState(true);
  const [timeoutSeconds, setTimeoutSeconds] = useState(String(DEFAULT_TIMEOUT_MS / 1000));
  const [runOnReadOnly, setRunOnReadOnly] = useState(false);
  const [hasChatOverride, setHasChatOverride] = useState(false);
  const [detected, setDetected] = useState<string[]>([]);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const {accountId} = await env.daemon.binding();
        const reply = (await env.daemon.query('sessions.getVerifyOnStop', {
          accountId,
          ...(sessionId ? {sessionId} : {}),
          ...(projectId ? {projectId} : {}),
        })) as VerifyGetReply;
        if (!active) return;
        const current = sessionId ? (reply.chat ?? reply.effective) : (reply.project ?? reply.effective);
        setEnabled(current.enabled === true);
        setCommandsText((current.commands ?? []).join('\n'));
        setAutoDetect(current.autoDetect !== false);
        setTimeoutSeconds(String(Math.round((current.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000)));
        setRunOnReadOnly(current.runOnReadOnly === true);
        setHasChatOverride(Boolean(sessionId && reply.chat));
        setDetected(reply.detectedCommands ?? []);
      } catch (err) {
        if (active) setError(messageOf(err) || t('Could not load verification settings.'));
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => { active = false; };
  }, [env.daemon, sessionId, projectId]);

  const commands = commandsText.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const seconds = Number(timeoutSeconds);
  const isTimeoutValid = timeoutSeconds.trim() !== '' && Number.isFinite(seconds) && seconds >= MIN_TIMEOUT_S && seconds <= MAX_TIMEOUT_S;
  const write = async (config: VerifyConfig | null, title: string) => {
    setSaving(true);
    setError('');
    try {
      const {accountId} = await env.daemon.binding();
      await env.daemon.mutate('sessions.setVerifyOnStop', {
        accountId,
        ...(sessionId ? {sessionId} : {}),
        ...(projectId ? {projectId} : {}),
        config,
      });
      env.toaster.show({kind: 'success', title});
      onClose();
    } catch (err) {
      setError(messageOf(err) || t('Could not save verification settings.'));
      setSaving(false);
    }
  };
  const save = () => {
    if (commands.length > MAX_COMMANDS) return setError(t('List up to {1} commands.', MAX_COMMANDS));
    if (!isTimeoutValid) return setError(t('Timeout must be {1} to {2} seconds.', MIN_TIMEOUT_S, MAX_TIMEOUT_S));
    // Every field is sent, so an emptied command list or a changed option is saved rather than left as it was.
    void write({enabled, commands, autoDetect, timeoutMs: Math.round(seconds * 1000), runOnReadOnly}, enabled ? t('Verify on stop enabled') : t('Verify on stop disabled'));
  };
  const optionsDisabled = !enabled || saving;

  return (
    <Dialog
      title={t('Verify on stop')}
      description={t('Run checks before ending a coding turn in {1} and record results inside the activity drawer.', scopeLabel)}
      isOpen
      width={480}
      canDismiss={!saving}
      onClose={onClose}
      error={error || undefined}
      footer={
        <>
          {hasChatOverride ? (
            <button type="button" className="kit-button kit-button--ghost settings-form__left" disabled={loading || saving} onClick={() => void write(null, t('Using the project default'))}>
              {t('Reset to project default')}
            </button>
          ) : null}
          <button type="button" className="kit-button kit-button--secondary" disabled={saving} onClick={onClose}>
            {t('Cancel')}
          </button>
          <button type="button" className="kit-button kit-button--default" disabled={loading || saving} onClick={save}>
            {saving && <Spinner />}
            {t('Save')}
          </button>
        </>
      }
    >
      {loading ? (
        <div className="settings-row">
          <Spinner />
          <span className="settings-row__description">{t('Loading…')}</span>
        </div>
      ) : (
        <div className="settings-form">
          <Group>
            <Row
              title={t('Run verification checks')}
              description={t('Off by default. Runs after coding turns complete.')}
            >
              <Switch label={t('Run verification checks')} isOn={enabled} onChange={setEnabled} />
            </Row>
          </Group>
          <label className="settings-field">
            <span>{t('Commands (one per line, up to {1})', MAX_COMMANDS)}</span>
            <textarea
              className="kit-input settings-textarea"
              rows={3}
              dir="ltr"
              disabled={optionsDisabled}
              placeholder={autoDetect && detected.length ? detected.join('\n') : 'pnpm test'}
              value={commandsText}
              onChange={event => setCommandsText(event.target.value)}
            />
            {enabled && !commands.length && (
              <small dir="auto">{autoDetect && detected.length
                ? t('Auto-detected: {1}', detected.join(' · '))
                : autoDetect ? t('No checks detected. Add a command to run verification.') : t('Add a command or turn on auto-detection to run verification.')}</small>
            )}
          </label>
          <Group>
            <Row title={t('Auto-detect checks')} description={t('Detect test, typecheck, build, and lint scripts when no commands are listed.')}>
              <Switch label={t('Auto-detect checks')} isOn={autoDetect} isDisabled={optionsDisabled} onChange={setAutoDetect} />
            </Row>
            <Row title={t('Run in read-only mode')} description={t('Also run checks after turns in Read only access.')}>
              <Switch label={t('Run in read-only mode')} isOn={runOnReadOnly} isDisabled={optionsDisabled} onChange={setRunOnReadOnly} />
            </Row>
            <Row title={t('Timeout (seconds)')}>
              <input
                className="kit-input"
                type="number"
                inputMode="numeric"
                min={MIN_TIMEOUT_S}
                max={MAX_TIMEOUT_S}
                step={5}
                aria-label={t('Timeout (seconds)')}
                aria-invalid={!isTimeoutValid || undefined}
                disabled={optionsDisabled}
                value={timeoutSeconds}
                onChange={event => setTimeoutSeconds(event.target.value)}
              />
            </Row>
          </Group>
        </div>
      )}
    </Dialog>
  );
}
