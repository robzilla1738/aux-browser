// A routine's proactive triggers in its dialog: a webhook, a file watch, git events and channel delivery. A daemon from
// before triggers (no procedure, or a null reply) leaves no trace in the dialog.
import {Copy, Eye, EyeOff, RotateCw} from 'lucide-react';
import {useEffect, useState, type ReactNode} from 'react';
import type {Env} from '../env.ts';
import {Select, Spinner, Switch} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';
import type {Connection} from './channels.ts';
import {isMissingProcedure} from './cli-mcp-sync.ts';
import {activeCount, draftOf, GIT_EVENTS, isDirty, MASK, triggersInput, triggersOf, whyNotValid, type ChannelDraft, type Draft, type GitEvent, type Platform, type Triggers} from './routine-triggers.ts';
import {t} from '../../strings/t.ts';

const icon = (Icon: typeof Copy) => <Icon size={16} strokeWidth={1.75} aria-hidden />;
const EVENT_LABELS: Record<GitEvent, string> = {commit: t('Commit'), branch: t('Branch'), merge: t('Merge')};
const PLATFORM_OPTIONS: readonly {value: Platform | ''; label: string}[] = [{value: '', label: t('Auto')}, {value: 'slack', label: 'Slack'}, {value: 'telegram', label: 'Telegram'}, {value: 'discord', label: 'Discord'}];

/** The connected channels, or an empty list where the daemon has none to give (the field is then typed). */
export function useConnections(env: Pick<Env, 'daemon'>, isWanted: boolean): Connection[] | undefined {
  const [connections, setConnections] = useState<Connection[]>();
  useEffect(() => {
    if (!isWanted || connections) return;
    let active = true;
    void env.daemon.binding().then(({accountId}) => env.daemon.query('channels.connections.list', {accountId})).then(
      list => active && setConnections(Array.isArray(list) ? (list as Connection[]) : []),
      () => active && setConnections([]),
    );
    return () => { active = false; };
  }, [env.daemon, isWanted]);
  return connections;
}

export type Field = (title: string, control: ReactNode) => ReactNode;
/** One labelled line in a bordered card, as the routine dialog's own lines. */
export const line: Field = (title, control) => (
  <label key={title} className="settings-row__line">
    <span>{title}</span>
    {control}
  </label>
);

/** A path or ID: typed left to right, never corrected. */
export const textInput = (label: string, value: string, isDisabled: boolean, change: (value: string) => void, placeholder?: string) => (
  <input className="kit-input settings-trigger__field" aria-label={label} dir="ltr" spellCheck={false} disabled={isDisabled} value={value} placeholder={placeholder} onChange={event => change(event.target.value)} />
);

/** Channel delivery's fields, shared by routine triggers and the heartbeat; `field` draws each in its surface's rows. */
export function ChannelDeliveryFields({draft, connections, isDisabled, field, onChange}: {draft: ChannelDraft; connections: Connection[] | undefined; isDisabled: boolean; field: Field; onChange(draft: ChannelDraft): void}) {
  const set = (change: Partial<ChannelDraft>) => onChange({...draft, ...change});
  const known = connections?.length ? connections : undefined;
  const options = known ? [...known.map(each => ({value: each.id, label: `${each.displayName} · ${each.platform}`})), ...(draft.connectionId && !known.some(each => each.id === draft.connectionId) ? [{value: draft.connectionId, label: draft.connectionId}] : [])] : [];
  const text = (label: string, value: string, change: (value: string) => void, placeholder?: string) => textInput(label, value, isDisabled, change, placeholder);
  return (
    <>
      {field(t('Channel delivery'), <Switch label={t('Channel delivery')} isOn={draft.enabled} isDisabled={isDisabled} onChange={enabled => set({enabled})} />)}
      {draft.enabled ? (
        <>
          {field(t('Connection'), known ? <Select label={t('Connection')} value={draft.connectionId || undefined} placeholder={t('Choose a connection')} options={options} isDisabled={isDisabled} onChange={connectionId => set({connectionId})} />
            : text(t('Connection ID'), draft.connectionId, connectionId => set({connectionId})))}
          {field(t('Thread or chat ID'), text(t('Thread or chat ID'), draft.threadId, threadId => set({threadId})))}
          {field(t('Channel ID'), text(t('Channel ID'), draft.channelId, channelId => set({channelId}), t('Optional')))}
          {field(t('Platform'), <Select label={t('Platform')} value={draft.platform} options={PLATFORM_OPTIONS} isDisabled={isDisabled} onChange={platform => set({platform})} />)}
        </>
      ) : null}
    </>
  );
}

export function RoutineTriggersSection({env, routineId, disabled}: {env: Env; routineId: string; disabled: boolean}) {
  const {daemon, toaster} = env;
  const [saved, setSaved] = useState<Triggers | null>();
  const [draft, setDraft] = useState<Draft>();
  const [isRevealed, setRevealed] = useState(false);
  const [pending, setPending] = useState<'save' | 'rotate'>();
  const [failure, setFailure] = useState('');
  const connections = useConnections(env, !!draft?.channel.enabled);
  const apply = (value: Triggers) => (setSaved(value), setDraft(draftOf(value)));
  useEffect(() => {
    let active = true;
    void daemon.binding().then(({accountId}) => daemon.query('routines.getTriggers', {accountId, routineId})).then(value => {
      if (!active) return;
      const triggers = triggersOf(value);
      if (triggers) apply(triggers);
      else setSaved(null);
    }, error => {
      if (!active) return;
      setSaved(null);
      if (!isMissingProcedure(error)) setFailure(messageOf(error) || t('Could not load triggers.'));
    });
    return () => { active = false; };
  }, [daemon, routineId]);
  if (!saved || !draft) return failure ? <p className="settings-row__description settings-inline-alert" role="alert">{failure}</p> : null;

  const why = whyNotValid(draft);
  const off = disabled || !!pending;
  const set = (change: Partial<Draft>) => setDraft({...draft, ...change});
  const mutate = async (kind: 'save' | 'rotate', input: (accountId: unknown) => object, done: string) => {
    setPending(kind);
    setFailure('');
    try {
      const {accountId} = await daemon.binding();
      const reply = triggersOf(await daemon.mutate('routines.setTriggers', input(accountId)));
      if (reply && kind === 'save') apply(reply);
      else if (reply) setSaved(reply);
      toaster.show({kind: 'success', title: done});
    } catch (error) {
      setFailure(messageOf(error) || t('Could not save triggers.'));
    } finally {
      setPending(undefined);
    }
  };
  const copy = (text: string, done: string) => void env.copy(text).then(() => toaster.show({kind: 'success', title: done}), () => toaster.show({kind: 'error', title: t('Could not copy')}));
  const {webhook} = saved;
  const count = activeCount(saved);
  const {fileWatch, gitEvent} = draft;
  const text = (label: string, value: string, change: (value: string) => void, placeholder?: string) => textInput(label, value, off, change, placeholder);
  const number = (label: string, value: string, unit: string, change: (value: string) => void, placeholder?: string) => (
    <span className="settings-buttons">
      <input className="kit-input settings-number settings-number--wide" aria-label={label} inputMode="decimal" disabled={off} value={value} placeholder={placeholder} onChange={event => change(event.target.value.replace(/[^\d.]/g, ''))} />
      <span className="settings-row__description">{unit}</span>
    </span>
  );
  const toggleEvent = (event: GitEvent) => set({gitEvent: {...gitEvent, events: gitEvent.events.includes(event) ? gitEvent.events.filter(each => each !== event) : [...gitEvent.events, event]}});
  return (
    <details className="settings-github-trigger settings-trigger">
      <summary className="kit-button kit-button--ghost kit-button--sm">{t('Proactive triggers')}{count ? ' · ' + t('{1} on', count) : ''}</summary>
      <div className="settings-bordered">
        {line(t('Webhook'), <Switch label={t('Webhook trigger')} isOn={draft.webhook} isDisabled={off} onChange={on => set({webhook: on})} />)}
        {draft.webhook ? (
          <>
            <div className="settings-row__line">
              <span>{t('URL')}</span>
              <span className="settings-buttons settings-trigger__value">
                <code className="settings-trigger__code" title={webhook.url}>{webhook.url}</code>
                <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" aria-label={t('Copy webhook URL')} onClick={() => copy(webhook.url, t('Webhook URL copied'))}>{icon(Copy)}</button>
              </span>
            </div>
            <div className="settings-row__line">
              <span>{t('Secret')}</span>
              <span className="settings-buttons settings-trigger__value">
                <code className="settings-trigger__code">{webhook.secret === null ? t('None') : isRevealed ? webhook.secret : MASK}</code>
                {webhook.secret !== null ? (
                  <>
                    <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" aria-label={isRevealed ? t('Hide secret') : t('Reveal secret')} aria-pressed={isRevealed} onClick={() => setRevealed(!isRevealed)}>{icon(isRevealed ? EyeOff : Eye)}</button>
                    <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" aria-label={t('Copy secret')} onClick={() => copy(webhook.secret!, t('Secret copied'))}>{icon(Copy)}</button>
                  </>
                ) : null}
                <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" aria-label={webhook.secret === null ? t('Create secret') : t('Rotate secret')} title={webhook.secret === null ? t('Create secret') : t('Rotate secret')} disabled={off}
                  onClick={() => void mutate('rotate', accountId => ({accountId, routineId, webhook: {enabled: webhook.enabled, rotateSecret: true}}), t('Secret rotated'))}>
                  {pending === 'rotate' ? <Spinner /> : icon(RotateCw)}
                </button>
              </span>
            </div>
          </>
        ) : null}
        {line(t('File watch'), <Switch label={t('File watch')} isOn={fileWatch.enabled} isDisabled={off} onChange={enabled => set({fileWatch: {...fileWatch, enabled}})} />)}
        {fileWatch.enabled ? (
          <>
            {line(t('Folder'), text(t('Workspace folder'), fileWatch.cwd, cwd => set({fileWatch: {...fileWatch, cwd}}), '~/Projects/app'))}
            {line(t('Patterns'), text(t('Glob patterns'), fileWatch.patterns, patterns => set({fileWatch: {...fileWatch, patterns}}), 'src/**/*.ts, package.json'))}
            {line(t('Debounce'), number(t('Debounce in milliseconds'), fileWatch.debounceMs, t('ms'), debounceMs => set({fileWatch: {...fileWatch, debounceMs}}), '1500'))}
          </>
        ) : null}
        {line(t('Git events'), <Switch label={t('Git events')} isOn={gitEvent.enabled} isDisabled={off} onChange={enabled => set({gitEvent: {...gitEvent, enabled}})} />)}
        {gitEvent.enabled ? (
          <>
            {line(t('Repository'), text(t('Repository path'), gitEvent.cwd, cwd => set({gitEvent: {...gitEvent, cwd}}), '~/Projects/app'))}
            <div className="settings-row__line">
              <span>{t('Events')}</span>
              <span className="settings-days settings-days--words" role="group" aria-label={t('Git events')}>
                {GIT_EVENTS.map(event => (
                  <button key={event} type="button" aria-pressed={gitEvent.events.includes(event)} disabled={off} onClick={() => toggleEvent(event)}>{EVENT_LABELS[event]}</button>
                ))}
              </span>
            </div>
            {line(t('Check every'), number(t('Poll interval in seconds'), gitEvent.pollSeconds, t('seconds'), pollSeconds => set({gitEvent: {...gitEvent, pollSeconds}}), '60'))}
          </>
        ) : null}
        <ChannelDeliveryFields draft={draft.channel} connections={connections} isDisabled={off} field={line} onChange={channel => set({channel})} />
        <div className="settings-row__line settings-trigger__footer">
          {failure ? <span className="settings-row__description settings-inline-alert" role="alert">{failure}</span> : <span className="settings-row__description" role="status">{why ?? ''}</span>}
          <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={off || !!why || !isDirty(draft, saved)} onClick={() => void mutate('save', accountId => triggersInput(accountId, routineId, draft), t('Triggers saved'))}>
            {pending === 'save' ? <Spinner /> : null}
            {t('Save triggers')}
          </button>
        </div>
      </div>
    </details>
  );
}
