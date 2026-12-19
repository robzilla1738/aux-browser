import {MessageCircle} from 'lucide-react';
import {useEffect, useState} from 'react';
import {useSlice, type Env} from '../env.ts';
import {changedFields} from '../daemon-settings.ts';
import {BackLink, Group, Page, Row, Section, Select, Switch} from '../kit/Kit.tsx';
import {APPS, BEFORE_SENDING, DEFAULTS, DURATIONS, instructionsToSave, needsConnecting, pressApp, ROWS, type Communication} from './communications.ts';
import {t} from '../../strings/t.ts';
import {useDiskAccess} from '../DiskAccess.tsx';

function Instructions({saved, isDisabled, onSave}: {saved: string; isDisabled: boolean; onSave(text: string): void}) {
  const [typed, setTyped] = useState(saved);
  // A value arriving from the daemon replaces what is shown.
  useEffect(() => void setTyped(saved), [saved]);
  return (
    <div className="settings-row settings-row--column">
      <div className="settings-row__label">
        <span className="settings-row__title" data-settings-field={ROWS.instructions.title}>
          {ROWS.instructions.title}
        </span>
        <span className="settings-row__description">{ROWS.instructions.description}</span>
      </div>
      <textarea
        className="kit-input settings-textarea"
        aria-label={ROWS.instructions.title}
        placeholder={t('Short, no emoji. Sign off as Alex.')}
        value={typed}
        disabled={isDisabled}
        onChange={event => setTyped(event.target.value)}
        onBlur={() => {
          const next = instructionsToSave(saved, typed);
          if (next !== undefined) onSave(next);
        }}
      />
    </div>
  );
}

export function Communications({env}: {env: Env}) {
  const value = (useSlice(env.settings.settings)?.communication as Communication | undefined) ?? DEFAULTS;
  const isSaving = useSlice(env.settings.pending).has('communication');
  // iMessage's tile is grey until access is granted; pressing it sets access up first.
  const disk = useDiskAccess(env);
  const hasAccess = disk.status === undefined ? undefined : disk.status === 'granted';
  // Only what a control changed; a nested group (the apps, replies, tone) goes as a whole.
  const save = (next: Communication) => void env.settings.patch('communication', changedFields(value, next));
  const isOff = !value.enabled;
  const access = {isMac: env.isMac, hasAccess};
  const setUp = disk.setUp;
  return (
    <Page title={t('Communications')} lead={<BackLink label={t('Back to Experiments')} onPress={() => env.navigate('experiments')} />}>
      <Group>
        <div className="settings-tile">
          <div className="settings-tile__text">
            <p className="settings-tile__title">{t('Let Aux reach out for you')}</p>
            <p className="settings-tile__description">{t('Let Aux send messages, write email, and make calls for you in your voice.')}</p>
          </div>
        </div>
      </Group>
      <Section title={t('Communications')} hidesHeading>
        <Group>
          <Row {...ROWS.enabled}>
            <Switch label={ROWS.enabled.title} isOn={value.enabled} isDisabled={isSaving} onChange={enabled => save({...value, enabled})} />
          </Row>
          <Row {...ROWS.beforeSending}>
            <Select label={ROWS.beforeSending.title} value={value.beforeSending} options={BEFORE_SENDING} isDisabled={isOff || isSaving} onChange={beforeSending => save({...value, beforeSending})} />
          </Row>
          <Row {...ROWS.watch}>
            <Switch label={ROWS.watch.title} isOn={value.watchReplies.enabled} isDisabled={isOff || isSaving} onChange={enabled => save({...value, watchReplies: {...value.watchReplies, enabled}})} />
          </Row>
          {value.watchReplies.enabled ? (
            <Row {...ROWS.duration}>
              <Select label={ROWS.duration.title} value={value.watchReplies.duration} options={DURATIONS} isDisabled={isOff || isSaving} onChange={duration => save({...value, watchReplies: {...value.watchReplies, duration}})} />
            </Row>
          ) : null}
          <Row {...ROWS.tone}>
            <Switch label={ROWS.tone.title} isOn={value.matchTone.enabled} isDisabled={isOff || isSaving} onChange={enabled => save({...value, matchTone: {...value.matchTone, enabled}})} />
          </Row>
          {value.matchTone.enabled ? <Instructions saved={value.matchTone.customInstructions} isDisabled={isOff || isSaving} onSave={customInstructions => save({...value, matchTone: {...value.matchTone, customInstructions}})} /> : null}
        </Group>
      </Section>
      <Section title={t('Detected Apps')}>
        <p className="settings-section__description">{t('Turn on the apps Aux can use.')}</p>
        <Group>
          <div className="settings-row settings-apps">
            {APPS.map(app => {
              const mustConnect = needsConnecting(app.id, access);
              const isOn = value.apps[app.id] && !mustConnect;
              return (
                <button key={app.id} type="button" className="settings-apps__tile" aria-pressed={isOn} data-connect={mustConnect || undefined} title={mustConnect ? t('Need to connect') : undefined} disabled={isOff || isSaving} onClick={async () => {
                  const next = await pressApp(app.id, value, access, setUp);
                  if (next) save(next);
                }}>
                  {app.host ? <img src={env.favicon(`https://${app.host}`, 64)} alt="" width={44} height={44} /> : <span className="settings-apps__glyph"><MessageCircle size={24} strokeWidth={1.75} aria-hidden /></span>}
                  <span>{app.name}</span>
                </button>
              );
            })}
          </div>
        </Group>
      </Section>
    </Page>
  );
}
