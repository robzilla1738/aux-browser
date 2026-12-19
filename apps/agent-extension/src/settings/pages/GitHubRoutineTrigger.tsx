import {useEffect, useState} from 'react';
import type {Env} from '../env.ts';
import {Select, Switch} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';
import {t} from '../../strings/t.ts';

type Outcome = 'success' | 'failure';
type EventChoice = Outcome | 'pullRequestOpened';
type Target = {kind: 'pullRequestOpened' | 'check'; outcome: Outcome | null; check: string | null; branch: string | null;
  repository: string; login: string; eventOnly: boolean};
type Config = {available: boolean; trigger: Target | null};
const events = [{value: 'pullRequestOpened', label: t('Pull request opened')},
  {value: 'failure', label: t('Check failed')}, {value: 'success', label: t('Check passed')}] as const;

export function GitHubRoutineTrigger({env, routineId, disabled, onSchedule}: {env: Env; routineId: string; disabled: boolean; onSchedule(eventOnly: boolean): void}) {
  const {daemon} = env;
  const [config, setConfig] = useState<Config>();
  const [event, setEvent] = useState<EventChoice>('pullRequestOpened');
  const [eventOnly, setEventOnly] = useState(false);
  const [check, setCheck] = useState('');
  const [branch, setBranch] = useState('');
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState('');
  const apply = (value: Config) => {
    setConfig(value);
    setEvent(value.trigger?.kind === 'check' ? value.trigger.outcome ?? 'failure' : 'pullRequestOpened');
    setEventOnly(value.trigger?.eventOnly ?? false);
    onSchedule(value.trigger?.eventOnly ?? false);
    setCheck(value.trigger?.check ?? '');
    setBranch(value.trigger?.branch ?? '');
  };
  useEffect(() => {
    let active = true;
    void daemon.binding().then(({accountId}) => daemon.query('code.githubCheckTrigger', {accountId, routineId})).then(value => {
      if (active) apply(value as Config);
    }, () => {
      if (active) setFailure(t('Could not load the GitHub trigger.'));
    });
    return () => { active = false; };
  }, [daemon, routineId]);
  if (config && !config.available) return null;
  const save = async (remove = false) => {
    setPending(true);
    setFailure('');
    try {
      const {accountId} = await daemon.binding();
      apply(await daemon.mutate('code.setGithubCheckTrigger', {accountId, routineId,
        trigger: remove ? null : {kind: event === 'pullRequestOpened' ? 'pullRequestOpened' : 'check',
          ...(event === 'pullRequestOpened' ? {} : {outcome: event, check}), branch, eventOnly}}) as Config);
    } catch (error) {
      setFailure(messageOf(error) || t('Could not save the GitHub trigger.'));
    } finally {
      setPending(false);
    }
  };
  const trigger = config?.trigger;
  const off = disabled || pending || !config;
  return (
    <details className="settings-github-trigger">
      <summary className="kit-button kit-button--ghost kit-button--sm">{t('GitHub event trigger')}{trigger ? ' · ' + t('On') : ''}</summary>
      <div className="settings-bordered">
        <p className="settings-row__description">{t('GitHub-triggered runs use Read only access on this Mac.')}</p>
        <p className="settings-row__description">{event === 'pullRequestOpened' ? t('Aux checks this Project’s GitHub event feed for new pull requests.') :
          t('Turn on pull request watching in a Project chat to use check results.')}</p>
        {trigger ? <p className="settings-row__description" role="status">{t('Watching {1} as @{2}', trigger.repository, trigger.login)}</p> : null}
        <label className="settings-row__line">
          <span>{t('Event')}</span>
          <Select label={t('GitHub event')} value={event} options={events} onChange={setEvent} isDisabled={off} />
        </label>
        {event !== 'pullRequestOpened' ? <label className="settings-row__line"><span>{t('Check name')}</span>
          <input className="kit-input" disabled={off} maxLength={256} value={check} placeholder={t('Any check')} onChange={event => setCheck(event.target.value)} />
        </label> : null}
        <label className="settings-row__line"><span>{t('Base branch')}</span>
          <input className="kit-input" disabled={off} maxLength={256} value={branch} placeholder={t('Any branch')} onChange={event => setBranch(event.target.value)} />
        </label>
        <label className="settings-row__line"><span>{t('Run only on GitHub events')}</span>
          <Switch label={t('Run only on GitHub events')} isDisabled={off} isOn={eventOnly} onChange={setEventOnly} />
        </label>
        <div className="settings-buttons">
          {trigger ? <button type="button" className="kit-button kit-button--ghost kit-button--sm" onClick={() => void save(true)} disabled={off}>{t('Remove GitHub trigger')}</button> : null}
          <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => void save()} disabled={off}>{t('Apply GitHub trigger')}</button>
        </div>
        {failure ? <p className="settings-row__description" role="alert">{failure}</p> : null}
      </div>
    </details>
  );
}
