import {ArrowUp} from 'lucide-react';
import {useEffect, useState} from 'react';
import {call, type Env} from '../env.ts';
import {Dialog, Select, Switch} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';
import {canAddRule, hoursError, hasChanges, isCleanupState, movedUp, newRule, orderedSpaces, spacesError, testLine, withField, type Cleanup, type CleanupState, type RouteTest, type RoutingState, type Rule} from './routing.ts';
import {t} from '../../strings/t.ts';

export function RoutingDialog({env, onClose}: {env: Env; onClose(): void}) {
  const prefs = env.prefs!;
  const [state, setState] = useState<RoutingState>();
  const [rules, setRules] = useState<Rule[]>([]);
  const [selected, setSelected] = useState<string>();
  const [failure, setFailure] = useState('');
  const [isBusy, setBusy] = useState(false);
  const [address, setAddress] = useState('');
  const [result, setResult] = useState('');
  const loaded = (next: RoutingState) => (setState(next), setRules(next.configuration.rules));
  useEffect(() => void call<RoutingState>(prefs, 'getRoutingState').then(reply => (reply.ok ? loaded(reply) : setFailure(reply.error || t('Routing is unavailable'))), error => setFailure(messageOf(error) || t('Routing is unavailable'))), [prefs]);
  const profiles = state?.profiles ?? [];
  const isChanged = state !== undefined && hasChanges(rules, state.configuration.rules);
  const rule = rules.find(each => each.id === selected);
  const edit = (change: Partial<Rule>) => setRules(rules.map(each => (each.id === selected ? withField(each, change) : each)));
  const busy = async (work: () => Promise<void>) => {
    setBusy(true);
    setFailure('');
    await work();
    setBusy(false);
  };
  const save = () =>
    busy(async () => {
      const reply = await call<RoutingState>(prefs, 'setRoutingRules', {revision: state!.configuration.revision, configuration: {...state!.configuration, rules}}).catch(error => ({ok: false, error: messageOf(error)}) as RoutingState);
      if (!reply.ok) return setFailure(reply.error || t('Could not save link routing'));
      loaded(reply);
      setResult('');
    });
  const test = () =>
    busy(async () => {
      const reply = await call<RouteTest>(prefs, 'testRoutingUrl', {url: address.trim()}).catch(error => ({ok: false, handled: false, error: messageOf(error)}) as RouteTest);
      if (reply.ok) setResult(testLine(reply, rules, profiles));
      else setFailure(reply.error || t('Could not resolve this URL'));
    });
  const destinations = profiles.flatMap(profile => [
    {profileId: profile.id, spaceId: '', label: profiles.length === 1 ? t('Current Space') : t('Current Space · {1}', profile.spaces[0]?.name ?? profile.name)},
    ...profile.spaces.map(space => ({profileId: profile.id, spaceId: space.id, label: space.name})),
  ]);
  const keyOf = ({profileId, spaceId}: {profileId: string; spaceId: string}) => JSON.stringify([profileId, spaceId]);
  const options = destinations.map(destination => ({value: keyOf(destination), label: destination.label}));
  const selectedDestination = rule && keyOf(rule);
  if (selectedDestination && !options.some(option => option.value === selectedDestination)) {
    options.push({value: selectedDestination, label: t('Unavailable Space')});
  }
  return (
    <Dialog
      title={t('Link routing')}
      description={t('Rules apply to new external links. Sign-in callbacks and links already navigating stay in their current browsing context. Higher priority wins, then the more specific path and host.')}
      isOpen
      canDismiss={!isBusy}
      onClose={onClose}
      width={520}
      footer={
        <>
          <button type="button" className="kit-button kit-button--secondary" disabled={isBusy} onClick={onClose}>
            {t('Close')}
          </button>
          <button type="button" className="kit-button kit-button--default" disabled={isBusy || !isChanged} onClick={() => void save()}>
            {isBusy ? t('Working…') : t('Save')}
          </button>
        </>
      }
    >
      {failure ? (
        <p className="settings-form__error" role="alert">
          {failure}
        </p>
      ) : null}
      {!state ? (
        <p className="settings-muted">{failure ? t('Routing is unavailable.') : t('Loading…')}</p>
      ) : (
        <div className="settings-form settings-form--tight">
          {rules.map((each, index) => (
            <div key={each.id} className="settings-rule">
              <Switch label={t('Enable rule for {1}', each.host || t('New site'))} isOn={each.enabled} isDisabled={isBusy} onChange={enabled => setRules(rules.map(one => (one.id === each.id ? {...one, enabled} : one)))} />
              <button type="button" className={`kit-button ${each.id === selected ? 'kit-button--secondary' : 'kit-button--ghost'} settings-rule__site`} onClick={() => setSelected(each.id)}>
                {each.host || t('New site')}
              </button>
              <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" aria-label={t('Move rule up')} disabled={index === 0 || isBusy} onClick={() => setRules(movedUp(rules, index))}>
                <ArrowUp size={14} strokeWidth={1.75} aria-hidden />
              </button>
              <button type="button" className="kit-button kit-button--ghost kit-button--sm" aria-label={t('Remove rule')} disabled={isBusy} onClick={() => (setRules(rules.filter(one => one.id !== each.id)), each.id === selected ? setSelected(undefined) : undefined)}>
                {t('Remove')}
              </button>
            </div>
          ))}
          <button
            type="button"
            className="kit-button kit-button--secondary settings-rule__add"
            disabled={!canAddRule(rules, profiles, isBusy)}
            onClick={() => {
              const added = newRule(crypto.randomUUID(), profiles);
              setRules([...rules, added]);
              setSelected(added.id);
            }}
          >
            {t('Add rule')}
          </button>
          {rule ? (
            <div className="settings-rule__fields">
              <label className="settings-form__field">
                <span>{t('Site')}</span>
                <input className="kit-input" value={rule.host} onChange={event => edit({host: event.target.value})} />
              </label>
              <label className="settings-rule__switch">
                {t('Include subdomains')}
                <Switch label={t('Include subdomains')} isOn={rule.subdomains} onChange={subdomains => edit({subdomains})} />
              </label>
              <label className="settings-form__field">
                <span>{t('Path (optional)')}</span>
                <input className="kit-input" value={rule.path} onChange={event => edit({path: event.target.value})} />
              </label>
              <label className="settings-form__field">
                <span>{t('Priority')}</span>
                <input className="kit-input" type="number" value={rule.priority} onChange={event => edit({priority: Number(event.target.value) || 0})} />
              </label>
              <label className="settings-form__field">
                <span>{t('Space')}</span>
                <Select label={t('Space')} value={selectedDestination} options={options} onChange={value => {
                  const destination = destinations.find(each => keyOf(each) === value);
                  if (destination) edit({profileId: destination.profileId, spaceId: destination.spaceId});
                }} />
              </label>
            </div>
          ) : null}
          <div className="settings-rule__test">
            <label className="settings-form__field">
              <span>{t('Test saved rules')}</span>
              <input className="kit-input" type="url" value={address} onChange={event => (setAddress(event.target.value), setResult(''))} />
            </label>
            <button type="button" className="kit-button kit-button--secondary" disabled={isBusy || isChanged || !address.trim()} onClick={() => void test()}>
              {t('Test URL')}
            </button>
          </div>
          {isChanged ? <p className="settings-muted settings-muted--small">{t('Save your changes before testing.')}</p> : null}
          {result ? (
            <p className="settings-muted" role="status">
              {result}
            </p>
          ) : null}
        </div>
      )}
    </Dialog>
  );
}

export function CleanupDialog({env, onClose}: {env: Env; onClose(): void}) {
  const prefs = env.prefs!;
  const [state, setState] = useState<CleanupState>();
  const [draft, setDraft] = useState<Cleanup>();
  const [hours, setHours] = useState('');
  const [generation, setGeneration] = useState<number | string>();
  const [failure, setFailure] = useState('');
  const [isBusy, setBusy] = useState(false);
  const [isSaved, setSaved] = useState(false);
  /** Reads the settings and shows what the browser holds; a changed owner means the profile changed under the dialog. */
  const read = async () => {
    const reply = await call<unknown>(prefs, 'getOrganizationSettings');
    if (!isCleanupState(reply)) throw new Error((reply as {error?: string} | null)?.error || t('Invalid tab cleanup settings.'));
    if (generation !== undefined && reply.ownerGeneration !== generation) throw new Error(t('The browsing context changed. Reopen settings before making changes.'));
    setGeneration(reply.ownerGeneration);
    setState(reply);
    setDraft(reply.cleanup);
    setHours(String(reply.cleanup.inactivityHours));
  };
  useEffect(() => void read().catch(error => setFailure(messageOf(error) || t('Settings are unavailable.'))), [prefs]);
  const change = (next: Partial<Cleanup>) => (setDraft({...draft!, ...next}), setSaved(false));
  const spaces = orderedSpaces(state?.spaces);
  const isAll = draft?.spaceIds == null;
  const invalid = draft ? (hoursError(hours) ?? spacesError(draft, state?.spaces)) : undefined;
  const isChanged = draft !== undefined && state !== undefined && JSON.stringify({...draft, inactivityHours: Number(hours)}) !== JSON.stringify(state.cleanup);
  const save = async () => {
    if (isBusy) return setFailure(t('A settings update is already in progress.'));
    setBusy(true);
    setFailure('');
    const reply = await call<{success: boolean; error?: string}>(prefs, 'setOrganizationCleanupPolicy', {ownerGeneration: state!.ownerGeneration, expectedRevision: state!.revision, enabled: draft!.enabled, inactivityHours: Number(hours), spaceIds: draft!.spaceIds ?? null}).catch(error => ({success: false, error: messageOf(error)}));
    // Either way the settings are read again: the dialog shows what the browser now holds, never what was asked for.
    await read().catch(() => {});
    if (reply.success) setSaved(true);
    else setFailure(reply.error || t('Settings were not saved.'));
    setBusy(false);
  };
  return (
    <Dialog
      title={t('Tab cleanup')}
      description={t('Cleanup is off by default. Pinned tabs stay available. Active work and protected tabs are kept.')}
      isOpen
      canDismiss={!isBusy}
      onClose={onClose}
      width={520}
      footer={
        <>
          <button type="button" className="kit-button kit-button--secondary" disabled={isBusy} onClick={onClose}>
            {t('Close')}
          </button>
          <button type="button" className="kit-button kit-button--default" disabled={isBusy || !isChanged || invalid !== undefined} onClick={() => void save()}>
            {isBusy ? t('Saving…') : t('Save')}
          </button>
        </>
      }
    >
      {failure ? (
        <p className="settings-form__error" role="alert">
          {failure}
        </p>
      ) : null}
      {!draft ? (
        <p className="settings-muted">{failure ? t('Settings are unavailable.') : t('Loading…')}</p>
      ) : (
        <div className="settings-form settings-form--tight">
          <label className="settings-rule__switch">
            {t('Clean up inactive tabs')}
            <Switch label={t('Clean up inactive tabs')} isOn={draft.enabled} onChange={enabled => change({enabled})} />
          </label>
          <label className="settings-form__field">
            <span>{t('Hours without activity')}</span>
            <input className="kit-input" type="number" min={1} max={87600} step={1} value={hours} onChange={event => (setHours(event.target.value), setSaved(false))} />
          </label>
          <label className="settings-rule__switch">
            <span>
              {t('All Spaces')}
              <small>{t('Include current and future Spaces that share these sign-ins.')}</small>
            </span>
            {/* Turning it off ticks every Space and shows one row for each. */}
            <Switch label={t('Clean up all Spaces')} isOn={isAll} isDisabled={!spaces.length} onChange={all => change({spaceIds: all ? null : spaces.map(space => space.id)})} />
          </label>
          {isAll
            ? null
            : spaces.map(space => (
                <label key={space.id} className="settings-rule__switch">
                  {space.name}
                  <Switch label={t('Clean up {1}', space.name)} isOn={draft.spaceIds!.includes(space.id)} onChange={isOn => change({spaceIds: isOn ? [...draft.spaceIds!, space.id] : draft.spaceIds!.filter(id => id !== space.id)})} />
                </label>
              ))}
          {invalid ? (
            <p className="settings-form__error" role="alert">
              {invalid}
            </p>
          ) : null}
          {isSaved ? (
            <p className="settings-muted" role="status">
              {t('Saved.')}
            </p>
          ) : null}
        </div>
      )}
    </Dialog>
  );
}
