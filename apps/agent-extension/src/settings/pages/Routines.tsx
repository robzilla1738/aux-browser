import {MessageSquare, History, Pause, Pencil, Play, Plus, Trash2} from 'lucide-react';
import {useEffect, useRef, useState} from 'react';
import {useLoaded, type Env} from '../env.ts';
import {Confirm, Group, Page, Row, RowMenu, Section, Switch} from '../kit/Kit.tsx';
import {PageFailed} from '../shell/Shell.tsx';
import {messageOf} from '../toasts.ts';
import {HeartbeatSection} from './HeartbeatSection.tsx';
import {RoutineDialog, RunHistory} from './RoutineDialog.tsx';
import {activity, description, disabled, otherDescription, split, switchLabel, toggled, type Routine} from './routines.ts';
import {t} from '../../strings/t.ts';
import {createRoutineChat} from './routine-chat.ts';
import {auxAddress} from '../../platform/pages.ts';

const icon = (Icon: typeof Play) => <Icon size={16} strokeWidth={1.75} aria-hidden />;

export type RoutineHandlers = {toggle(): void; runNow(): void; history(): void; edit(): void; remove(): void};
export function routineActions(routine: Routine, isBusy: boolean, on: RoutineHandlers) {
  const off = disabled(routine, {isBusy});
  return [
    {label: routine.status === 'active' ? t('Pause') : t('Resume'), icon: icon(routine.status === 'active' ? Pause : Play), shortcutKey: 'p', isDisabled: off.toggle, onPress: on.toggle},
    {label: t('Run now'), icon: icon(Play), shortcutKey: 'r', isDisabled: off.runNow, onPress: on.runNow},
    {label: t('Run history'), icon: icon(History), shortcutKey: 'h', isDisabled: off.history, onPress: on.history},
    {label: t('Edit'), icon: icon(Pencil), shortcutKey: 'e', isDisabled: off.edit, onPress: on.edit},
    {label: t('Remove'), icon: icon(Trash2), shortcutKey: 'd', isDestructive: true, isDisabled: off.remove, onPress: on.remove},
  ];
}

export function Routines({env}: {env: Env}) {
  const {daemon, toaster} = env;
  const read = useLoaded(async () => (await daemon.query('routines.list', {withActivity: true, accountId: (await daemon.binding()).accountId})) as Routine[], [daemon], error => toaster.show({kind: 'error', title: messageOf(error) || t('Could not load routines.')}));
  const routines = read.value;
  // A routine a chat made or changed (the agent's aux_settings, routine_update) shows at once.
  const reread = useRef(read.reread);
  reread.current = read.reread;
  useEffect(() => {
    return env.subscribe?.(['routine:changed'], () => reread.current());
  }, [env.subscribe]);
  useEffect(() => {
    if (!routines?.some(row => row.lastRun?.status === 'running' || row.lastRun?.status === 'suspended')) return;
    const timer = setInterval(() => { if (!document.hidden) reread.current(); }, 5000);
    return () => clearInterval(timer);
  }, [routines]);
  const [busy, setBusy] = useState<string>();
  const [removing, setRemoving] = useState<Routine>();
  // The dialog follows the address, also on a fresh load.
  const mode = env.query.get('mode');
  const [history, setHistory] = useState<Routine>();
  if (!routines) return read.failure === undefined ? null : <PageFailed failure={read.failure} onRetry={read.retry} />;

  const change = async (routine: Routine, procedure: string, more: object, failure: string) => {
    setBusy(routine.id);
    try {
      const result = await daemon.mutate(procedure, {accountId: (await daemon.binding()).accountId, routineId: routine.id, ...more});
      read.reread();
      if (procedure === 'routines.runNow' && result === false) toaster.show({kind: 'error', title: failure});
    } catch (error) {
      toaster.show({kind: 'error', title: messageOf(error) || failure});
    }
    setBusy(undefined);
  };
  const startChat = async () => {
    setBusy('create-chat');
    try {
      env.open(await createRoutineChat(env));
    } catch (error) {
      toaster.show({kind: 'error', title: messageOf(error) || t('Could not start a chat.')});
    } finally {
      setBusy(undefined);
    }
  };
  const toggle = (routine: Routine) => void change(routine, 'routines.update', {revision: routine.revision ?? null, status: toggled(routine)}, t('Could not update routine.'));
  const {mine, others} = split(routines);
  return (
    <Page title={t('Routines')}>
      <Section title={t('My routines')}>
        <Group>
          {mine.map(routine => {
            const off = disabled(routine, {isBusy: busy === routine.id});
            const summary = (
              <>
                <span className="settings-row__title">{routine.name}</span>
                <span className="settings-row__description settings-routine__parts">
                  {description(routine).map(part => (
                    <span key={part}>{part}</span>
                  ))}
                </span>
                {activity(routine).map(line => <span key={line} className="settings-row__description">{line}</span>)}
              </>
            );
            return (
              <div key={routine.id} className="settings-row settings-routine">
                {routine.parentSessionId ? (
                  <a className="settings-routine__link" href={auxAddress(`/u/${env.accountId}/tasks/${routine.parentSessionId}`)}>
                    {summary}
                  </a>
                ) : (
                  <button type="button" className="settings-routine__link" disabled={off.edit} onClick={() => env.navigate('routines', {mode: 'edit', id: routine.id})}>
                    {summary}
                  </button>
                )}
                <Switch label={switchLabel(routine)} isOn={routine.status === 'active'} isDisabled={off.toggle} onChange={() => toggle(routine)} />
                <RowMenu
                  label={t('Actions for {1}', routine.name)}
                  width={160}
                  actions={routineActions(routine, busy === routine.id, {
                    toggle: () => toggle(routine),
                    runNow: () => void change(routine, 'routines.runNow', {}, t('Could not run routine')),
                    history: () => setHistory(routine),
                    edit: () => env.navigate('routines', {mode: 'edit', id: routine.id}),
                    remove: () => setRemoving(routine),
                  })}
                />
              </div>
            );
          })}
          <button type="button" className="settings-row settings-row--pressable settings-row--action" disabled={busy === 'create-chat'} onClick={() => void startChat()}>
            <MessageSquare size={16} strokeWidth={1.75} aria-hidden />
            <span className="settings-row__title">{t('Set up in chat')}</span>
          </button>
          <button type="button" className="settings-row settings-row--pressable settings-row--action" onClick={() => env.navigate('routines', {mode: 'create'})}>
            <Plus size={16} strokeWidth={1.75} aria-hidden />
            <span className="settings-row__title" data-settings-field={t('Create')}>
              {t('Create')}
            </span>
          </button>
        </Group>
      </Section>
      {others.length ? (
        <Section title={t('On other Macs')}>
          <Group>
            {others.map(routine => (
              <Row key={routine.id} title={routine.name} description={otherDescription(routine)} />
            ))}
          </Group>
        </Section>
      ) : null}
      <HeartbeatSection env={env} />
      {mode === 'create' || mode === 'edit' ? <RoutineDialog env={env} routineId={mode === 'edit' ? (env.query.get('id') ?? undefined) : undefined}
        projectId={mode === 'create' ? env.query.get('projectId') : null} onClose={() => env.navigate('routines')} onSaved={read.reread} /> : null}
      {history ? <RunHistory env={env} routine={history} onClose={() => setHistory(undefined)} /> : null}
      <Confirm
        question={removing && {title: t('Remove “{1}”?', removing.name), description: t('This routine will no longer run. Past runs will be kept.'), action: t('Remove')}}
        onAnswer={isConfirmed => {
          if (isConfirmed && removing) void change(removing, 'routines.delete', {revision: removing.revision ?? null}, t('Could not remove routine.'));
          setRemoving(undefined);
        }}
      />
    </Page>
  );
}
