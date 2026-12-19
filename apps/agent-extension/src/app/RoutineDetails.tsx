import '../settings/settings.css';
import {Laptop, Pause} from 'lucide-react';
import {useEffect, useState, type ReactNode} from 'react';
import {createPortal} from 'react-dom';
import {Confirm, RowMenu, Spinner} from '../settings/kit/Kit.tsx';
import type {Device} from '../settings/pages/account.ts';
import {describeRoutine} from '../settings/pages/describe-routine.ts';
import {RunHistory} from '../settings/pages/RoutineDialog.tsx';
import {routineActions} from '../settings/pages/Routines.tsx';
import {toggled} from '../settings/pages/routines.ts';
import {messageOf} from '../settings/toasts.ts';
import type {AppEnv} from './env.ts';
import {DEVICES_KEPT_MS, needsDevices, runsOn, when, type RoutineSummary} from './routine-details.ts';
import {t} from '../strings/t.ts';
import {auxAddress} from '../platform/pages.ts';

const STATUS = {active: t('Active'), paused: t('Paused'), completed: t('Completed')} as const;

let devicesRead: {accountId: string; at: number; list: Promise<Device[] | undefined>} | undefined;
/** The account's devices, kept five minutes for that account; a failed read is not tried again before then. */
function accountDevices(env: AppEnv): Promise<Device[] | undefined> {
  if (devicesRead?.accountId !== env.accountId || Date.now() - devicesRead.at > DEVICES_KEPT_MS)
    devicesRead = {accountId: env.accountId, at: Date.now(), list: env.daemon.query('accounts.auth.devices', {accountId: Number(env.accountId)}).then(list => list as Device[], () => undefined)};
  return devicesRead.list;
}

function Pair({term, children}: {term: string; children: ReactNode}) {
  return (
    <div className="app-routine__pair">
      <dt>{term}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function Time({at, none}: {at: string | null | undefined; none: string}) {
  if (!at) return <span className="app-routine__none">{none}</span>;
  const {words, full} = when(at, Date.now());
  return <time dateTime={at} title={full}>{words}</time>;
}

export function RoutineDetails({env, routine, onChanged}: {env: AppEnv; routine: RoutineSummary; onChanged(): void}) {
  const [devices, setDevices] = useState<Device[] | 'loading'>();
  const [isBusy, setBusy] = useState(false);
  const [isRemoving, setRemoving] = useState(false);
  const [isShowingHistory, setShowingHistory] = useState(false);
  const isNaming = needsDevices(routine);
  useEffect(() => {
    if (!isNaming) return;
    setDevices('loading');
    void accountDevices(env).then(setDevices);
  }, [isNaming]);
  const change = async (procedure: string, more: object, failure: string) => {
    setBusy(true);
    try {
      await env.daemon.mutate(procedure, {accountId: Number(env.accountId), routineId: routine.id, ...more});
      onChanged();
    } catch (error) {
      env.toaster.show({kind: 'error', title: messageOf(error) || failure});
    }
    setBusy(false);
  };
  const actions = routineActions(routine, isBusy, {
    toggle: () => void change('routines.update', {revision: routine.revision ?? null, status: toggled(routine)}, t('Could not update routine.')),
    runNow: () => void change('routines.runNow', {}, t('Could not run routine')),
    history: () => setShowingHistory(true),
    edit: () => env.open(auxAddress(`/u/${env.accountId}/settings/routines?${new URLSearchParams({mode: 'edit', id: routine.id})}`)),
    remove: () => setRemoving(true),
  });
  return (
    <section className="app-routine" aria-label={t('Routine details')}>
      <div className="app-routine__header">
        <h2 className="kit-menu__label app-routine__title">{t('Routine details')}</h2>
        <RowMenu label={t('Routine actions')} width={160} actions={actions} trigger={{inside: true, className: 'kit-button kit-button--ghost kit-button--icon-xs app-routine__menu', icon: <span className="kit-ellipsis" aria-hidden />}} />
      </div>
      <dl className="app-routine__list">
        <Pair term={t('Status')}>
          <span className="app-routine__status" data-status={routine.status}>
            {routine.status === 'paused' ? <Pause size={12} strokeWidth={1.75} aria-hidden /> : <span className="app-routine__dot" aria-hidden />}
            {STATUS[routine.status]}
          </span>
        </Pair>
        <Pair term={t('Repeat')}>{describeRoutine(routine)}</Pair>
        <Pair term={t('Last run')}>
          <Time at={routine.lastRunAt} none={t('Not run yet')} />
        </Pair>
        <Pair term={t('Next run')}>
          <Time at={routine.nextRunAt} none={t('Not scheduled')} />
        </Pair>
        <Pair term={t('Runs on')}>
          {devices === 'loading' ? (
            <Spinner />
          ) : (
            <span className="app-routine__device">
              {routine.environment === 'device' ? <Laptop size={14} strokeWidth={1.75} aria-hidden /> : null}
              {runsOn(routine, devices)}
            </span>
          )}
        </Pair>
      </dl>
      {/* Over the page, not in the Summary's pane: showing a dialog closes the pane, and the dialog stays. */}
      {createPortal(
        <>
          {isShowingHistory ? <RunHistory env={env} routine={routine} onClose={() => setShowingHistory(false)} /> : null}
          <Confirm
            question={isRemoving ? {title: t('Remove “{1}”?', routine.name), description: t('This routine will no longer run. Past runs will be kept.'), action: t('Remove')} : undefined}
            onAnswer={isConfirmed => {
              if (isConfirmed) void change('routines.delete', {revision: routine.revision ?? null}, t('Could not remove routine.'));
              setRemoving(false);
            }}
          />
        </>,
        document.body,
      )}
    </section>
  );
}
