// Settings › Routines › Heartbeat check-in: a periodic check against HEARTBEAT.md's checklist, for the Space or a
// Project. A daemon from before heartbeats (no procedure, or a null reply) leaves the page as it was.
import {Play} from 'lucide-react';
import {useEffect, useState, type ReactNode} from 'react';
import type {Env} from '../env.ts';
import {Group, Row, Section, Select, Spinner, Switch} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';
import {isMissingProcedure} from './cli-mcp-sync.ts';
import {draftOf, heartbeatOf, INTERVALS, isDirty, lastRunLine, scopeOf, settingsInput, statusWord, whyNotValid, type Draft, type Heartbeat, type RunReply} from './heartbeat.ts';
import type {Project} from './projects.ts';
import {ChannelDeliveryFields, useConnections} from './RoutineTriggersSection.tsx';
import {t} from '../../strings/t.ts';

const SPACE = '';
const row = (title: string, control: ReactNode) => <Row key={title} title={title}>{control}</Row>;

export function HeartbeatSection({env}: {env: Env}) {
  const {daemon, toaster} = env;
  const [target, setTarget] = useState(SPACE);
  const [heartbeat, setHeartbeat] = useState<Heartbeat | null>();
  const [draft, setDraft] = useState<Draft>();
  const [content, setContent] = useState('');
  const [projects, setProjects] = useState<Project[]>([]);
  const [pending, setPending] = useState<'settings' | 'content' | 'run'>();
  const [failure, setFailure] = useState('');
  const connections = useConnections(env, !!draft?.channel.enabled);
  const scope = async () => scopeOf((await daemon.binding()).accountId, target || undefined);
  const apply = (value: Heartbeat) => (setHeartbeat(value), setDraft(draftOf(value)), setContent(value.content));
  useEffect(() => {
    let active = true;
    setFailure('');
    void scope().then(input => daemon.query('routines.getHeartbeat', input)).then(value => {
      if (!active) return;
      const read = heartbeatOf(value);
      if (read) apply(read);
      else if (target) setFailure(t('Could not load the heartbeat.'));
      else setHeartbeat(null);
    }, error => {
      if (!active) return;
      if (isMissingProcedure(error)) setHeartbeat(null);
      else setFailure(messageOf(error) || t('Could not load the heartbeat.'));
    });
    return () => { active = false; };
  }, [daemon, target]);
  const isShown = !!heartbeat;
  useEffect(() => {
    if (!isShown) return;
    void daemon.binding().then(({accountId}) => daemon.query('projects.list', {accountId})).then(list => setProjects(Array.isArray(list) ? (list as Project[]).filter(each => !each.archivedAt) : []), () => {});
  }, [daemon, isShown]);
  if (heartbeat === null || (!heartbeat && !failure)) return null;

  const work = async (kind: NonNullable<typeof pending>, task: () => Promise<void>, fallback: string) => {
    setPending(kind);
    setFailure('');
    try {
      await task();
    } catch (error) {
      setFailure(messageOf(error) || fallback);
    } finally {
      setPending(undefined);
    }
  };
  const save = (kind: 'settings' | 'content', input: object, done: string) => work(kind, async () => {
    const reply = heartbeatOf(await daemon.mutate('routines.setHeartbeat', input));
    if (reply && kind === 'settings') apply(reply);
    else if (reply) (setHeartbeat(reply), setContent(reply.content));
    toaster.show({kind: 'success', title: done});
  }, t('Could not save the heartbeat.'));
  const runNow = () => work('run', async () => {
    const input = await scope();
    const ran = (await daemon.mutate('routines.runHeartbeatNow', input)) as RunReply;
    toaster.show({kind: ran.status === 'error' ? 'error' : 'success', title: t('Heartbeat: {1}', statusWord(ran.status)), description: ran.summary || undefined});
    const fresh = heartbeatOf(await daemon.query('routines.getHeartbeat', input));
    if (fresh) setHeartbeat(current => current && {...current, lastRunAt: fresh.lastRunAt, lastStatus: fresh.lastStatus, lastSummary: fresh.lastSummary});
  }, t('Could not run the heartbeat.'));

  const off = !!pending || !heartbeat;
  const set = (change: Partial<Draft>) => draft && setDraft({...draft, ...change});
  const why = draft && whyNotValid(draft);
  const time = (label: string, value: string, change: (value: string) => void) => (
    <input className="kit-input settings-time settings-time--short" aria-label={label} dir="ltr" inputMode="numeric" maxLength={5} placeholder="HH:MM" disabled={off} value={value} onChange={event => change(event.target.value)} />
  );
  return (
    <Section title={t('Heartbeat check-in')}>
      {projects.length ? (
        <Group>
          {row(t('Target'), <Select label={t('Heartbeat target')} value={target} isDisabled={!!pending} options={[{value: SPACE, label: t('This Space')}, ...projects.map(each => ({value: each.id, label: each.name}))]} onChange={setTarget} />)}
        </Group>
      ) : null}
      {heartbeat && draft ? (
        <>
          <Group>
            {row(t('Check in'), <Switch label={t('Heartbeat check-in')} isOn={draft.enabled} isDisabled={off} onChange={enabled => set({enabled})} />)}
            {row(t('Interval'), (
              <span className="settings-buttons">
                {draft.interval === 'custom' ? (
                  <>
                    <input className="kit-input settings-number" aria-label={t('Interval in minutes')} inputMode="numeric" disabled={off} value={draft.customMinutes} onChange={event => set({customMinutes: event.target.value.replace(/\D/g, '')})} />
                    <span className="settings-row__description">{t('minutes')}</span>
                  </>
                ) : null}
                <Select label={t('Heartbeat interval')} value={draft.interval} options={INTERVALS} isDisabled={off} onChange={interval => set({interval})} />
              </span>
            ))}
            {row(t('Active hours'), (
              <span className="settings-buttons">
                {draft.hasActiveHours ? (
                  <>
                    {time(t('Active hours start'), draft.start, start => set({start}))}
                    <span className="settings-row__description" aria-hidden>–</span>
                    {time(t('Active hours end'), draft.end, end => set({end}))}
                  </>
                ) : null}
                <Switch label={t('Active hours')} isOn={draft.hasActiveHours} isDisabled={off} onChange={hasActiveHours => set({hasActiveHours})} />
              </span>
            ))}
            <ChannelDeliveryFields draft={draft.channel} connections={connections} isDisabled={off} field={row} onChange={channel => set({channel})} />
            {why || isDirty(draft, heartbeat) ? (
              <div className="settings-row settings-row--end">
                {why ? <span className="settings-row__description" role="status">{why}</span> : null}
                <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={off || !!why} onClick={async () => void save('settings', settingsInput((await daemon.binding()).accountId, target || undefined, draft), t('Heartbeat saved'))}>
                  {pending === 'settings' ? <Spinner /> : null}
                  {t('Save')}
                </button>
              </div>
            ) : null}
          </Group>
          <Group>
            <Row title={t('Last run')} description={lastRunLine(heartbeat)}>
              <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={off} onClick={() => void runNow()}>
                {pending === 'run' ? <Spinner /> : <Play size={16} strokeWidth={1.75} aria-hidden />}
                {t('Run heartbeat now')}
              </button>
            </Row>
          </Group>
          <Group>
            <Row title="HEARTBEAT.md" description={heartbeat.filePath ?? undefined} isStacked>
              <div className="settings-heartbeat__editor">
                <textarea className="kit-input settings-textarea settings-textarea--mono settings-textarea--tall" aria-label={t('HEARTBEAT.md checklist')} dir="ltr" spellCheck={false} disabled={off} value={content} placeholder={t('- [ ] Check that the build is green')} onChange={event => setContent(event.target.value)} />
                <div className="settings-buttons settings-heartbeat__actions">
                  <button type="button" className="kit-button kit-button--outline kit-button--sm" disabled={off || content === heartbeat.content} onClick={async () => void save('content', {...(await scope()), content}, t('Checklist saved'))}>
                    {pending === 'content' ? <Spinner /> : null}
                    {t('Save checklist')}
                  </button>
                </div>
              </div>
            </Row>
          </Group>
        </>
      ) : null}
      {failure ? <p className="settings-row__description settings-inline-alert" role="alert">{failure}</p> : null}
    </Section>
  );
}
