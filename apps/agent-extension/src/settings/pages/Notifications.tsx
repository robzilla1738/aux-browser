// Settings → Notifications: macOS notification permission status, Aux task notification categories,
// completion sound controls, and a shortcut to browser site notification permissions.
import {ArrowUpRight, Megaphone, RotateCcw} from 'lucide-react';
import {useEffect, useRef, useState} from 'react';
import {decodeAudio, packagedSound, systemSound} from '../../platform/alert-sound.ts';
import {bytesToBase64} from '../../platform/base64.ts';
import {SOUNDS} from '../../platform/sounds.ts';
import {t} from '../../strings/t.ts';
import {call, has, useSlice, type Env} from '../env.ts';
import {Group, Page, PressableRow, Row, Section, Switch} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';
import * as rules from './notifications.ts';
import type {CompletionSound, TaskNotifications} from './notifications.ts';

const accountOf = async (env: Env) => ({accountId: (await env.daemon.binding()).accountId});

function CompletionSoundRow({env, sound}: {env: Env; sound: CompletionSound | undefined}) {
  const {daemon, toaster} = env;
  const [isBusy, setBusy] = useState(false);
  const isSaving = useSlice(env.settings.pending).has('completionSound');
  const chooser = useRef<HTMLInputElement>(null);
  const custom = rules.customSoundName(sound);
  const change = async (procedure: string, input: object = {}) => {
    setBusy(true);
    try {
      const reply = (await daemon.mutate(procedure, {...(await accountOf(env)), ...input})) as {settings: Record<string, unknown>; warnings?: string[]};
      env.settings.replace(reply.settings);
      for (const warning of reply.warnings ?? []) toaster.show({kind: 'warning', title: warning});
    } catch (error) {
      toaster.show({kind: 'error', title: messageOf(error) || t('Could not update the completion sound.')});
    }
    setBusy(false);
  };
  const preview = async () => {
    try {
      if (!has(env.prefs, 'playAlertSound')) throw new Error('This browser does not play sounds for Aux.');
      let soundData = custom ? undefined : await packagedSound(SOUNDS.success);
      if (custom) {
        const found = (await daemon.query('settings.getCompletionSound', await accountOf(env)).catch(() => null)) as {mimeType: string; data: string} | null;
        if (!found?.data) return toaster.show({kind: 'error', title: t('Aux can’t find your completion sound. Choose another file or restore the default.')});
        soundData = await systemSound({mimeType: found.mimeType, data: found.data}, decodeAudio);
      }
      await call(env.prefs, 'playAlertSound', soundData);
    } catch {
      toaster.show({kind: 'error', title: t('Could not play completion sound.')});
    }
  };
  const chosen = async (file: File) => {
    if (file.size > rules.SOUND_LIMIT_BYTES) return toaster.show({kind: 'error', title: t('Sound file must be 512 KB or smaller.')});
    let data: string;
    try {
      data = bytesToBase64(new Uint8Array(await file.arrayBuffer()));
    } catch {
      return toaster.show({kind: 'error', title: t('Failed to read file.')});
    }
    await change('settings.setCompletionSound', {fileName: file.name, mimeType: file.type || 'application/octet-stream', data});
  };
  return (
    <div className="settings-row settings-row--column">
      <div className="settings-row__line">
        <div className="settings-row__label">
          <span className="settings-row__title" data-settings-field={t('Completion sound')}>{t('Completion sound')}</span>
          <span className="settings-row__description">{t('Play a sound when agents finish or need attention')}</span>
        </div>
        <Switch label={t('Completion sound')} isOn={sound?.enabled !== false} isDisabled={isBusy || isSaving} onChange={enabled => void env.settings.patch('completionSound', {enabled})} />
      </div>
      <div className="settings-buttons">
        <button type="button" className="kit-button kit-button--outline kit-button--xs" aria-label={t('Play completion sound')} disabled={isBusy} onClick={() => void preview()}>
          <Megaphone size={12} strokeWidth={1.75} aria-hidden />
          {t('Preview')}
        </button>
        <button type="button" className="kit-button kit-button--outline kit-button--xs" disabled={isBusy} onClick={() => chooser.current?.click()}>
          {t('Change')}
        </button>
        {custom ? (
          <>
            <button type="button" className="kit-button kit-button--outline kit-button--icon-xs" aria-label={t('Reset to default')} title={t('Reset to default')} disabled={isBusy} onClick={() => void change('settings.resetCompletionSound')}>
              <RotateCcw size={12} strokeWidth={1.75} aria-hidden />
            </button>
            <span className="settings-file-name" title={custom}>
              {custom}
            </span>
          </>
        ) : null}
        <input
          ref={chooser}
          type="file"
          accept="audio/*"
          hidden
          aria-label={t('Completion sound file')}
          onChange={event => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (file) void chosen(file);
          }}
        />
      </div>
    </div>
  );
}

export function Notifications({env}: {env: Env}) {
  const settings = useSlice(env.settings.settings) ?? {};
  const pending = useSlice(env.settings.pending);
  const notifications = {...rules.ALL_NOTIFICATIONS, ...(settings.agentTaskNotifications as Partial<TaskNotifications> | undefined)};
  const [system, setSystem] = useState<string>();

  useEffect(() => {
    const prefs = env.prefs;
    if (!has(prefs, 'getSystemNotificationStatus')) return;
    let isCurrent = true;
    const refresh = () => void call<string>(prefs, 'getSystemNotificationStatus').then(status => (isCurrent ? setSystem(status) : undefined), () => {});
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      isCurrent = false;
      window.removeEventListener('focus', refresh);
    };
  }, [env.prefs]);

  return (
    <Page title={t('Notifications')}>
      {system === 'denied' || system === 'notDetermined' ? (
        <Group>
          <Row title={t('Notifications are off for Aux in macOS')} description={t('Allow notifications in macOS so Aux can tell you when a chat finishes or needs you.')}>
            <button
              type="button"
              className="kit-button kit-button--outline kit-button--sm"
              onClick={() => void (has(env.prefs, 'requestSystemNotifications') ? call<string>(env.prefs, 'requestSystemNotifications').then(setSystem, () => {}) : undefined)}
            >
              {system === 'notDetermined' ? t('Allow') : t('Open System Settings')}
            </button>
          </Row>
        </Group>
      ) : null}

      <Section title={t('Task notifications')}>
        <Group>
          {rules.NOTIFICATION_KINDS.map(kind => (
            <Row key={kind.key} title={kind.label} description={kind.description}>
              <Switch
                label={kind.label}
                isOn={notifications[kind.key]}
                isDisabled={pending.has('agentTaskNotifications')}
                onChange={enabled => void env.settings.patch('agentTaskNotifications', {[kind.key]: enabled})}
              />
            </Row>
          ))}
        </Group>
      </Section>

      <Section title={t('Sound')}>
        <Group>
          <CompletionSoundRow env={env} sound={settings.completionSound as CompletionSound | undefined} />
        </Group>
      </Section>

      <Section title={t('Websites')}>
        <Group>
          <PressableRow
            title={t('Site notifications')}
            description={t('Choose which websites can ask to send notifications.')}
            onPress={() => env.open('aux://settings/content/notifications')}
            trailing={<ArrowUpRight size={16} strokeWidth={1.75} aria-hidden />}
          />
        </Group>
      </Section>
    </Page>
  );
}
