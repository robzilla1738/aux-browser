import dayjs from 'dayjs';
import {widgetRoutinePrompt} from '../../../../shared/widget-routine.ts';
import {Pause, Play} from 'lucide-react';
import {useEffect, useState} from 'react';
import type {Env} from '../env.ts';
import {Confirm, Dialog, Select, Spinner, Switch} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';
import {ACCESS_MODES} from './agent.ts';
import {GitHubRoutineTrigger} from './GitHubRoutineTrigger.tsx';
import {RoutinePlaybookLinkPicker} from './RoutinePlaybookLink.tsx';
import {RoutineTriggersSection} from './RoutineTriggersSection.tsx';
import {SearchableModelSelect} from './ModelSelect.tsx';
import {effortOf, keyOf, modelOptions, shownChoice, withChoice, type Available} from './models-page.ts';
import {THINKING_WORDS} from '../../chat/composer/models.ts';
import * as form_ from './routine-form.ts';
import type {Form, Saved} from './routine-form.ts';
import {DAYS, daysInWords, FIRST_INTERVAL_MINUTES, QUARTER_HOURS, timeLabel, typedTime, type DayCode, type Schedule, type Time} from './schedule.ts';
import {t} from '../../strings/t.ts';
import {runTime} from './routines.ts';
import {auxAddress} from '../../platform/pages.ts';

const accountOf = async (env: Pick<Env, 'daemon'>) => ({accountId: (await env.daemon.binding()).accountId});
const NINE: Time = {hour: 9, minute: 0};
const DAY_LABELS: Record<DayCode, string> = {MO: t('Monday'), TU: t('Tuesday'), WE: t('Wednesday'), TH: t('Thursday'), FR: t('Friday'), SA: t('Saturday'), SU: t('Sunday')};
const timeOf = (schedule: Schedule): Time => 'time' in schedule ? schedule.time :
  schedule.repeat === 'once' ? {hour: schedule.at.getHours(), minute: schedule.at.getMinutes()} : NINE;

/** Typed text is read as a time when the field is left; what cannot be read leaves the old time. */
function TimeField({label, time, isDisabled, onChange}: {label: string; time: Time; isDisabled: boolean; onChange(time: Time): void}) {
  const [typed, setTyped] = useState(timeLabel(time));
  useEffect(() => void setTyped(timeLabel(time)), [time.hour, time.minute]);
  const take = () => {
    const read = typedTime(typed, time);
    if (read) onChange(read);
    else setTyped(timeLabel(time));
  };
  return (
    <>
      <input className="kit-input settings-time" aria-label={label} list="routine-times" value={typed} disabled={isDisabled} onChange={event => setTyped(event.target.value)} onBlur={take} onKeyDown={event => (event.key === 'Enter' && !event.nativeEvent.isComposing ? (event.preventDefault(), take()) : event.key === 'Escape' ? setTyped(timeLabel(time)) : undefined)} />
      <datalist id="routine-times">
        {QUARTER_HOURS.map(quarter => (
          <option key={timeLabel(quarter)} value={timeLabel(quarter)} />
        ))}
      </datalist>
    </>
  );
}

function ScheduleRows({schedule, isDisabled, onChange}: {schedule: Schedule; isDisabled: boolean; onChange(schedule: Schedule): void}) {
  const repeat = form_.repeatOf(schedule);
  const time = timeOf(schedule);
  const choose = (next: typeof repeat) => {
    if (next === 'once') {
      const at = schedule.repeat === 'once' && Number.isFinite(schedule.at.getTime()) ? schedule.at : (() => {
        const tomorrow = new Date();
        tomorrow.setDate(tomorrow.getDate() + 1);
        tomorrow.setHours(time.hour, time.minute, 0, 0);
        return tomorrow;
      })();
      return onChange({repeat: 'once', at});
    }
    onChange(next === 'interval' ? {repeat: 'interval', minutes: FIRST_INTERVAL_MINUTES} : next === 'daily' ? {repeat: 'daily', time} : next === 'weekdays' ? {repeat: 'weekdays', time} : next === 'weekly' ? {repeat: 'weekly', days: ['MO'], time} : {repeat: 'custom', every: 'day', interval: 2, time});
  };
  const days = schedule.repeat === 'weekly' || (schedule.repeat === 'custom' && schedule.every === 'week') ? (schedule.days ?? ['MO']) : undefined;
  /** The last chosen day cannot be removed. */
  const toggleDay = (day: DayCode) => {
    const next = days!.includes(day) ? days!.filter(each => each !== day) : [...days!, day];
    if (next.length) onChange({...schedule, days: next} as Schedule);
  };
  const number = (label: string, value: number, unit: string, set: (value: number) => void) => (
    <label className="settings-row__line">
      <span>{t('Every')}</span>
      <span className="settings-buttons">
        <input className="kit-input settings-number" aria-label={label} inputMode="numeric" value={Number.isFinite(value) && value > 0 ? String(value) : ''} disabled={isDisabled} onChange={event => set(Number(event.target.value.replace(/\D/g, '')))} />
        <span className="settings-row__description">{unit}</span>
      </span>
    </label>
  );
  return (
    <>
      <label className="settings-row__line">
        <span>{t('Repeat')}</span>
        <Select label={t('Repeat')} isDisabled={isDisabled} value={repeat} options={[{value: 'once', label: t('Once')}, {value: 'interval', label: t('Interval')}, {value: 'daily', label: t('Daily')}, {value: 'weekdays', label: t('Weekdays')}, {value: 'weekly', label: t('Weekly')}, {value: 'custom', label: t('Custom')}] as const} onChange={choose} />
      </label>
      {schedule.repeat === 'custom' ? (
        <label className="settings-row__line">
          <span>{t('Repeats')}</span>
          <Select label={t('Repeats')} isDisabled={isDisabled} value={schedule.every} options={[{value: 'day', label: t('Daily')}, {value: 'week', label: t('Weekly')}] as const} onChange={every => onChange({...schedule, every, ...(every === 'week' ? {days: schedule.days ?? ['MO']} : {})})} />
        </label>
      ) : null}
      {schedule.repeat === 'interval' ? number(t('Interval in minutes'), schedule.minutes, t('minutes'), minutes => onChange({repeat: 'interval', minutes})) : null}
      {schedule.repeat === 'custom' ? number(t('Interval'), schedule.interval, schedule.every === 'day' ? (schedule.interval === 1 ? t('day') : t('days')) : schedule.interval === 1 ? t('week') : t('weeks'), interval => onChange({...schedule, interval})) : null}
      {days ? (
        <div className="settings-row__line">
          <span>{t('On')}</span>
          <span className="settings-days" role="group" aria-label={t('On {1}', daysInWords(days))}>
            {DAYS.map(day => (
              <button key={day} type="button" aria-pressed={days.includes(day)} aria-label={DAY_LABELS[day]} disabled={isDisabled} onClick={() => toggleDay(day)}>
                {DAY_LABELS[day].slice(0, 2)}
              </button>
            ))}
          </span>
        </div>
      ) : null}
      {'time' in schedule ? (
        <label className="settings-row__line">
          <span>{schedule.repeat === 'custom' ? t('Start time') : t('Time')}</span>
          <TimeField label={t('Routine time')} time={schedule.time} isDisabled={isDisabled} onChange={next => onChange({...schedule, time: next})} />
        </label>
      ) : null}
      {schedule.repeat === 'once' ? (
        <label className="settings-row__line">
          <span>{t('Run at')}</span>
          <input className="kit-input" type="datetime-local" aria-label={t('Routine run time')} disabled={isDisabled} value={dayjs(schedule.at).format('YYYY-MM-DDTHH:mm')} onChange={event => {
            if (!event.target.value) return;
            const parsed = new Date(event.target.value);
            if (Number.isFinite(parsed.getTime())) onChange({repeat: 'once', at: parsed});
          }} />
        </label>
      ) : null}
      {schedule.repeat === 'raw' ? (
        <label className="settings-row__line">
          <span>{t('Rule')}</span>
          <textarea className="kit-input settings-textarea settings-textarea--mono" rows={3} aria-label={t('Custom RRULE')} disabled={isDisabled} value={schedule.rule} onChange={event => onChange({repeat: 'raw', rule: event.target.value})} />
        </label>
      ) : null}
    </>
  );
}

type Preview = {nextRunAt: string | null; timezone: string};
function SchedulePreview({env, routine, form, start, disabled, tomorrow, runNow, now}: {
  env: Env; routine?: Saved | undefined; form: Form; start: Form; disabled: boolean;
  tomorrow(at: Date): void; runNow(): void; now: number;
}) {
  const schedule = form.schedule;
  const valid = form_.ruleOrUndefined(schedule);
  const rule = valid && routine ? form_.editedRule(routine, schedule, start.schedule) : valid;
  const [preview, setPreview] = useState<{rule: string; result?: Preview}>();
  useEffect(() => {
    if (!rule) return;
    let current = true;
    const read = async () => {
      try {
        const input = await accountOf(env);
        const result = await env.daemon.query('routines.previewSchedule', {...input, rrule: rule}) as Preview;
        if (current) setPreview({rule, result});
      } catch {
        if (current) setPreview({rule});
      }
    };
    const timer = setTimeout(read, 120);
    const tick = setInterval(read, 30000);
    return () => { current = false; clearTimeout(timer); clearInterval(tick); };
  }, [env.daemon, rule]);
  if (!rule) return null;
  if (schedule.repeat === 'once' && form_.hasPassed(schedule, now)) return (
    <div className="settings-row__line" role="status">
      <span>{t('This time has passed.')}</span>
      <span className="settings-buttons">
        <button type="button" className="kit-button kit-button--secondary kit-button--sm" disabled={disabled} onClick={() => tomorrow(form_.nextDay(schedule.at))}>{t('Tomorrow')}</button>
        {routine?.status !== 'paused' ? <button type="button" className="kit-button kit-button--secondary kit-button--sm" disabled={disabled || !form_.isValid(form)} onClick={runNow}>{t('Save and run now')}</button> : null}
      </span>
    </div>
  );
  if (preview?.rule !== rule) return null;
  const result = preview.result;
  const next = result?.nextRunAt;
  return <div className="settings-row__line" role="status"><span className="settings-row__description">
    {!result ? t('Could not preview schedule.') : !next ? t('No upcoming runs') :
      routine?.status === 'paused' ? t('Paused · If resumed now, {1}', runTime(next, result.timezone)) :
      t('Next run on {1} · {2}', t('this Mac'), runTime(next, result.timezone))}
  </span></div>;
}

type Chat = {id: string; title?: string};
/** The most chats one read of the list returns (the daemon's own limit). */
const CHATS_PAGE = 200;
/** Every chat a routine may run in, newest first, read a page at a time. */
async function allChats(daemon: Env['daemon'], input: object): Promise<Chat[]> {
  const all: Chat[] = [];
  for (;;) {
    const page = await daemon.query('sessions.listPreviewItems', {...input, limit: CHATS_PAGE, cursor: all.length}) as Chat[];
    all.push(...page);
    if (page.length < CHATS_PAGE) return all;
  }
}

type WidgetTarget = {id: string; title: string; instruction?: string; model?: string};

export function RoutineDialog({env, routineId, projectId = null, widget, onClose, onSaved}: {
  env: Env; routineId: string | undefined; projectId?: string | null; widget?: WidgetTarget; onClose(): void; onSaved(): void;
}) {
  const {daemon} = env;
  const isCreating = routineId === undefined;
  const [loaded, setLoaded] = useState<{routine: Saved | undefined; start: Form; canEdit: boolean; available: Available[]} | 'missing' | 'failed'>();
  const [attempt, setAttempt] = useState(0);
  const [form, setForm] = useState<Form>();
  const [eventOnly, setEventOnly] = useState(false);
  const [now, setNow] = useState(Date.now);
  const once = form?.schedule.repeat === 'once' ? form.schedule.at.getTime() : undefined;
  useEffect(() => {
    if (once === undefined) return;
    let timer: ReturnType<typeof setTimeout>;
    const update = () => {
      const time = Date.now();
      setNow(time);
      if (once > time) timer = setTimeout(update, Math.min(once - time, 2_147_483_647));
    };
    update();
    return () => clearTimeout(timer);
  }, [once]);
  const [isBusy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const [isAsking, setAsking] = useState(false);
  const [chats, setChats] = useState<Chat[]>();
  useEffect(() => {
    let current = true;
    setLoaded(undefined);
    setForm(undefined);
    void (async () => {
      const input = await accountOf(env);
      const [settings, available, saved] = await Promise.all([daemon.query('settings.getAll', input) as Promise<Record<string, unknown>>, (daemon.query('models.listAvailable', input).catch(() => [])) as Promise<Available[]>, isCreating ? undefined : (daemon.query('routines.get', {...input, routineId}) as Promise<Saved | null>)]);
      if (!current) return;
      if (saved === null) return setLoaded('missing');
      const routine = saved && {...saved, timezone: String(settings.timezone ?? saved.timezone ?? 'UTC')};
      // A default model that no longer exists is shown as its replacement, as on the Models page.
      const defaults = {model: shownChoice(settings.defaultModel as form_.Model | undefined, available) as form_.Model | undefined, permissionMode: settings.defaultPermissionMode as string | undefined};
      const start = routine ? form_.formOf(routine, defaults) : form_.newForm(defaults);
      if (widget && isCreating) {
        start.name = t('Update {1}', widget.title);
        start.prompt = widget.instruction ?? '';
        if (widget.model && modelOptions(available).some(option => option.value === widget.model)) {
          start.model = withChoice(start.model, widget.model, available) as form_.Model;
        }
      }
      setEventOnly(routine?.metadata?.githubTrigger?.eventOnly === true);
      setLoaded({routine, start, canEdit: form_.isEditable(settings.routineDeviceId, routine), available});
      setForm(start);
    })().catch(() => { if (current) setLoaded('failed'); });
    return () => { current = false; };
  }, [routineId, widget?.id, attempt]);
  // The chats a routine may run in, all of them, read when that type is first chosen.
  useEffect(() => void (form?.type === 'child' && !chats ? accountOf(env).then(input => allChats(daemon, input)).then(setChats, () => setChats([])) : undefined), [form?.type]);

  if (loaded === 'failed')
    return (
      <Dialog title={t('Could not load the routine editor')} isOpen width={576} onClose={onClose} footer={
        <>
          <button type="button" className="kit-button kit-button--secondary" onClick={onClose}>{t('Close')}</button>
          <button type="button" className="kit-button kit-button--default" onClick={() => setAttempt(value => value + 1)}>{t('Retry')}</button>
        </>
      } />
    );
  if (!loaded || (loaded !== 'missing' && !form))
    return (
      <Dialog title={t('Routine')} isOpen width={576} onClose={onClose} footer={null}>
        <Spinner />
      </Dialog>
    );
  if (loaded === 'missing' || !form)
    return (
      <Dialog
        title={t('Routine not found')}
        isOpen
        width={576}
        onClose={onClose}
        footer={
          <button type="button" className="kit-button kit-button--secondary" onClick={onClose}>
            {t('Close')}
          </button>
        }
      />
    );
  const {routine, start, canEdit, available} = loaded;
  const isOff = !canEdit || isBusy;
  const set = (change: Partial<Form>) => setForm({...form, ...change});
  const close = () => (form_.hasChanges(form, start) ? setAsking(true) : onClose());
  const run = async (work: () => Promise<void>, fallback: string) => {
    if (!canEdit) return setFailure(form_.READ_ONLY);
    setFailure('');
    setBusy(true);
    try {
      await work();
    } catch (error) {
      setFailure(messageOf(error) || fallback);
    }
    setBusy(false);
  };
  const save = (runImmediately = false) =>
    run(async () => {
      const {accountId} = await accountOf(env);
      let savedId = routine?.id;
      if (routine) await daemon.mutate('routines.update', form_.updateInput(accountId, routine, form, start));
      else {
        const browserProfile = (await daemon.binding()).browserProfile;
        // The user edits the task; the routine receives a stable widget ID and reads the current layout on each run.
        const draft = widget ? {...form, prompt: widgetRoutinePrompt(widget.id, form.prompt)} : form;
        const created = (await daemon.mutate('routines.create', form_.createInput(accountId, draft, projectId, browserProfile?.profileId ? {profileId: browserProfile.profileId, browserMode: env.host.isIncognito ? 'incognito' : 'default'} : undefined))) as {id: string; parentSessionId?: string};
        savedId = created.id;
        // A routine that runs in a task lands in that task.
        if (created.parentSessionId) env.open(auxAddress(`/u/${accountId}/tasks/${created.parentSessionId}`));
      }
      // A saved routine stays saved if the separate Run now operation fails.
      if (runImmediately && savedId) {
        try {
          const started = await daemon.mutate('routines.runNow', {accountId, routineId: savedId});
          if (started === false) throw new Error(t('Routine saved but could not start.'));
        } catch (error) {
          env.toaster.show({kind: 'error', title: messageOf(error) || t('Routine saved but could not start.')});
        }
      }
      onSaved();
      onClose();
    }, t('Could not save routine.'));
  const flip = () => run(async () => (await daemon.mutate('routines.update', {...(await accountOf(env)), routineId: routine!.id, revision: routine!.revision, status: routine!.status === 'active' ? 'paused' : 'active'}), onSaved(), onClose()), t('Could not update routine.'));
  const routineEffort = effortOf(form.model, available);
  return (
    <>
      <Dialog
        title={form_.titleOf(routine, isCreating)}
        isOpen
        width={576}
        canDismiss={!isBusy}
        onClose={close}
        error={failure}
        why={isOff ? undefined : form_.whyNotValid(form)}
        footer={
          <>
            {isCreating ? (
              <button type="button" className="kit-button kit-button--secondary" disabled={isBusy} onClick={close}>
                {t('Cancel')}
              </button>
            ) : (
              <button type="button" className="kit-button kit-button--secondary" disabled={isOff || routine!.status === 'completed'} onClick={() => void flip()}>
                {routine!.status === 'active' ? <Pause size={16} strokeWidth={1.75} aria-hidden /> : <Play size={16} strokeWidth={1.75} aria-hidden />}
                {routine!.status === 'active' ? t('Pause') : t('Resume')}
              </button>
            )}
            <button type="button" className="kit-button kit-button--default" disabled={isOff || !form_.isValid(form)} onClick={() => void save()}>
              {isBusy ? <Spinner /> : null}
              {!eventOnly && form_.hasPassed(form.schedule, now) ? t('Save without running') : t('Save')}
            </button>
          </>
        }
      >
        <p className="settings-visually-hidden">{form_.descriptionOf(routine, canEdit)}</p>
        <div className="settings-form settings-routine-form">
          <label className="settings-field">
            <span>{t('Title')}</span>
            <input className="kit-input" placeholder={t('Routine name')} value={form.name} disabled={isOff} onChange={event => set({name: event.target.value})} />
          </label>
          {widget ? <p className="settings-row__description">{form.permissionMode === 'read-only'
            ? t('Read only can’t publish widget data. Choose Auto or Full access under Advanced to publish changes.')
            : t('Aux will use connected tools for this task and publish the result to “{1}”. Runs use the model and schedule below.', widget.title)}</p> : null}
          <label className="settings-field">
            <span>{widget ? t('What should Aux look up?') : t('Prompt')}</span>
            <textarea className="kit-input settings-routine-form__prompt" value={form.prompt} disabled={isOff} onChange={event => set({prompt: event.target.value})} />
          </label>
          <div className="settings-bordered">
            {eventOnly ? <p className="settings-row__description">{t('On GitHub events')}</p> :
              <ScheduleRows schedule={form.schedule} isDisabled={isOff} onChange={schedule => set({schedule})} />}
            {!eventOnly && canEdit ? <SchedulePreview now={now} env={env} routine={routine} form={form} start={start} disabled={isOff}
              tomorrow={at => set({schedule: {repeat: 'once', at}})} runNow={() => void save(true)} /> : null}
            <div className="settings-row__line settings-routine-model">
              <span>{t('Model')}</span>
              <SearchableModelSelect label={t('Model')} isDisabled={isOff || !available.length} placeholder={t('No models')} value={form.model && keyOf(form.model)} options={modelOptions(available)} onChange={key => set({model: withChoice(form.model, key, available) as NonNullable<Form['model']>})} />
            </div>
            {form.model && routineEffort.levels.length ? (
              <label className="settings-row__line">
                <span>{t('Effort')}</span>
                <Select label={t('Effort')} isDisabled={isOff} value={routineEffort.level} options={routineEffort.levels.map(level => ({value: level, label: THINKING_WORDS[level] ?? level}))} onChange={thinkingLevel => set({model: {...form.model!, thinkingLevel}})} />
              </label>
            ) : null}
            {!routine || routine.environment === 'device' ? (
              <label className="settings-row__line">
                <span>{t('Notifications')}</span>
                <Switch label={t('Routine notifications')} isOn={form.notificationsEnabled} isDisabled={isOff} onChange={notificationsEnabled => set({notificationsEnabled})} />
              </label>
            ) : null}
          </div>
          {canEdit && routine?.projectId ? <GitHubRoutineTrigger env={env} routineId={routine.id} disabled={isOff} onSchedule={setEventOnly} /> : null}
          {canEdit && routine ? <RoutinePlaybookLinkPicker env={env} routineId={routine.id} disabled={isOff} /> : null}
          {canEdit && routine ? <RoutineTriggersSection env={env} routineId={routine.id} disabled={isOff} /> : null}
          <details>
            <summary className="kit-button kit-button--ghost kit-button--sm">{t('Advanced')}</summary>
            <div className="settings-bordered">
              <label className="settings-row__line" title={isCreating ? undefined : t('A routine’s type is set when it is created.')}>
                <span>{t('Type')}</span>
                <Select label={t('Routine type')} isDisabled={isOff || !isCreating} value={form.type} options={[{value: 'standalone', label: t('Standalone')}, {value: 'child', label: t('Runs in task')}] as const} onChange={type => set({type})} />
              </label>
              {form.type === 'child' ? (
                <label className="settings-row__line">
                  <span>{t('Runs in task')}</span>
                  <Select label={t('Runs in task')} isDisabled={isOff || !isCreating || !chats} placeholder={chats ? t('Select task') : t('Loading task...')} value={form.parentSessionId} options={(chats ?? []).map(chat => ({value: chat.id, label: chat.title || t('Untitled task')}))} onChange={parentSessionId => set({parentSessionId})} />
                </label>
              ) : null}
              <label className="settings-row__line">
                <span>{t('Access')}</span>
                <Select label={t('Access')} isDisabled={isOff} value={form.permissionMode} options={ACCESS_MODES.map(({value, label}) => ({value: value as string, label}))} onChange={permissionMode => set({permissionMode})} />
              </label>
              <label className="settings-row__line">
                <span>{t('Environment')}</span>
                <Select label={t('Routine environment')} isDisabled value="device" options={[{value: 'device', label: routine?.environment === 'cloud' ? t('Cloud') : t('This computer')}]} onChange={() => {}} />
              </label>
            </div>
          </details>
        </div>
      </Dialog>
      <Confirm
        question={isAsking ? {title: t('Discard changes?'), description: t('Your unsaved changes will be lost.'), action: t('Discard')} : undefined}
        onAnswer={isConfirmed => {
          setAsking(false);
          if (isConfirmed) onClose();
        }}
      />
    </>
  );
}

// ---- Run history

type Run = {id: string; title?: string; updatedAt?: string; status?: string};
const RUNS_PAGE = 50;

export function RunHistory({env, routine, onClose}: {env: Pick<Env, 'daemon' | 'open'>; routine: {id: string; name: string; parentSessionId?: string}; onClose(): void}) {
  const [runs, setRuns] = useState<Run[]>();
  const [state, setState] = useState<'loading' | 'failed' | 'idle'>('loading');
  const [hasMore, setMore] = useState(false);
  const [chosen, setChosen] = useState<Run>();
  const load = async (from: number) => {
    setState('loading');
    try {
      const {accountId} = await accountOf(env);
      // One more than a page is asked for: the fifty-first only says older runs exist.
      const page = (await env.daemon.query('sessions.listPreviewItems', {accountId, routineId: routine.id, ...(routine.parentSessionId ? {parentId: routine.parentSessionId} : {}), cursor: from, limit: RUNS_PAGE + 1})) as Run[];
      setRuns(current => [...(from ? (current ?? []) : []), ...page.slice(0, RUNS_PAGE)]);
      setMore(page.length > RUNS_PAGE);
      setState('idle');
    } catch {
      setState('failed');
    }
  };
  useEffect(() => void load(0), [routine.id]);
  return (
    <Dialog
      title={routine.name}
      description={t('Run history')}
      isOpen
      width={1024}
      onClose={onClose}
      footer={
        <button type="button" className="kit-button kit-button--secondary" onClick={onClose}>
          {t('Close')}
        </button>
      }
    >
      <div className="settings-runs">
        <nav aria-label={t('Routine runs')}>
          {(runs ?? []).map(run => (
            <button key={run.id} type="button" className="kit-button kit-button--ghost" aria-current={run.id === chosen?.id ? 'true' : undefined} onClick={() => setChosen(run)}>
              <span>{run.updatedAt ? dayjs(run.updatedAt).format('MMM D, YYYY h:mm A') : run.title || t('Run')}</span>
              <small>{run.status ?? ''}</small>
            </button>
          ))}
          {state === 'loading' ? <Spinner /> : null}
          {state === 'failed' ? (
            <p className="settings-dialog__text">
              {t('Could not load runs.')}{' '}
              <button type="button" className="kit-button kit-button--ghost kit-button--sm" onClick={() => void load(runs?.length ?? 0)}>
                {t('Retry')}
              </button>
            </p>
          ) : null}
          {state === 'idle' && !runs?.length ? <p className="settings-dialog__text">{t('No runs yet.')}</p> : null}
          {state !== 'failed' && hasMore ? (
            <button type="button" className="kit-button kit-button--ghost kit-button--sm" disabled={state === 'loading'} onClick={() => void load(runs!.length)}>
              {t('Load older runs')}
            </button>
          ) : null}
        </nav>
        <div>
          {chosen ? (
            <>
              <p className="settings-dialog__text">{chosen.title || t('This run')}</p>
              <button type="button" className="kit-button kit-button--outline" onClick={() => void accountOf(env).then(({accountId}) => env.open(auxAddress(`/u/${accountId}/tasks/${chosen.id}`)))}>
                {t('Open this run')}
              </button>
            </>
          ) : (
            <p className="settings-dialog__text">{t('Select a run to view its conversation.')}</p>
          )}
        </div>
      </div>
    </Dialog>
  );
}
