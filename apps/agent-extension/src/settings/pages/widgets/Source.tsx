import {useId, useState} from 'react';
import {widgetInterval, type Widget, type WidgetSource} from '../../../../../shared/widgets.ts';
import {t} from '../../../strings/t.ts';
import {useLoaded, type Env} from '../../env.ts';
import {Group, Row, Select, Switch} from '../../kit/Kit.tsx';
import {ModelSelect} from '../ModelSelect.tsx';
import {modelOptions, type Available} from '../models-page.ts';
import {isCalendar, sourceName, sources, type Edit} from './common.ts';
import {Field, Fold} from './Fields.tsx';

type Connection = {secret?: string; setSecret(secret?: string): void; saved?: Widget};
type Kind = WidgetSource['kind'];

function ManualData({source, update}: {source: WidgetSource; update(change: Partial<WidgetSource>): void}) {
  const [json, setJson] = useState(source.data !== undefined && typeof source.data !== 'string');
  const [text, setText] = useState(() => json ? JSON.stringify(source.data, null, 2) : String(source.data ?? ''));
  const [invalid, setInvalid] = useState(false);
  function change(value: string, asJson: boolean) {
    setText(value);
    setJson(asJson);
    try {
      update({data: asJson ? JSON.parse(value) : value});
      setInvalid(false);
    } catch {
      setInvalid(true);
    }
  }
  return <Row title={t('Content')} description={json ? t('Enter a number, a list or an object. Blocks can read individual fields.') : undefined} isStacked>
    <Select label={t('Content type')} value={json} options={[{value: false, label: t('Plain text')}, {value: true, label: t('JSON')}]} onChange={next => change(text, next)} />
    <textarea className={json ? 'kit-input wgt-code' : 'kit-input'} rows={json ? 5 : 3} aria-label={t('Content')} aria-invalid={invalid}
      ref={el => el?.setCustomValidity(invalid ? t('Enter valid JSON.') : '')} value={text} onChange={event => change(event.target.value, json)} />
    {invalid ? <span className="wgt-error">{t('Enter valid JSON.')}</span> : null}
  </Row>;
}

// A credential follows the destination it was entered for. Even a draft credential never follows an edited URL.
function sameConnection(a: WidgetSource, b: WidgetSource) {
  return a.kind === b.kind && a.url === b.url && a.auth === b.auth && a.header === b.header;
}

function TimeZone({zone, change}: {zone?: string; change(zone?: string): void}) {
  const list = useId();
  const [zones] = useState(() => ['UTC', ...Intl.supportedValuesOf('timeZone')]);
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
  let valid = true;
  if (zone?.trim()) {
    try { new Intl.DateTimeFormat(undefined, {timeZone: zone.trim()}); }
    catch { valid = false; }
  }
  return <Row title={t('Time zone')} description={valid ? t('Leave blank for local time.') : t('Check the time zone.')}>
    <input className="kit-input" type="text" autoComplete="off" spellCheck={false} aria-label={t('Time zone')}
      list={list} value={zone ?? ''} placeholder={local} aria-invalid={!valid}
      ref={input => input?.setCustomValidity(valid ? '' : t('Check the time zone.'))}
      onChange={event => change(event.target.value || undefined)} />
    <datalist id={list}>{zones.map(name => <option key={name} value={name}>{name.replaceAll('_', ' ')}</option>)}</datalist>
  </Row>;
}

function ConnectionRows({spec, update, saved, secret, setSecret}: Edit & Connection) {
  const {source} = spec;
  const {kind} = source;
  const hasSaved = saved?.hasSecret && sameConnection(source, saved.source);
  const change = (values: Partial<WidgetSource>) => {
    const next = {...source, ...values};
    if (!sameConnection(source, next)) setSecret(undefined);
    update({source: next});
  };
  const choose = (value: Kind) => {
    setSecret(undefined);
    const suggest = !saved && !spec.schedule && spec.intervalMinutes === widgetInterval(kind);
    update({source: {kind: value}, ...(value === 'clock' ? {kind: 'clock'} : {}),
      ...(suggest ? {intervalMinutes: widgetInterval(value)} : {})});
  };
  return <>
    <Row title={t('Source type')}>
      <Select<Kind> label={t('Source type')} value={kind} options={(Object.keys(sources) as Kind[]).map(value => ({value, label: value === 'clock' && isCalendar(spec) ? t('Calendar') : sources[value]}))} onChange={choose} />
    </Row>
    {kind === 'manual' ? <ManualData source={source} update={change} /> : null}
    {kind === 'weather' ? <>
      <Field label={t('Location')} value={source.city} hint={t('City or coordinates for Open-Meteo')} placeholder={t('Baton Rouge, LA')} onChange={city => change({city})} />
      <Row title={t('Temperature')}>
        <Select label={t('Temperature')} value={source.unit ?? 'c'} options={[{value: 'f', label: t('Fahrenheit')}, {value: 'c', label: t('Celsius')}] as const} onChange={unit => change({unit})} />
      </Row>
    </> : null}
    {kind === 'clock' || spec.kind === 'clock' ? <TimeZone zone={source.timezone} change={timezone => change({timezone})} /> : null}
    {kind === 'agent' ? <Row title={t('Publish from chat or a routine')} description={saved ? t('Tell Aux to publish updates to widget {1}.', saved.id) : t('After saving, ask Aux to publish data to this widget by name.')} /> : null}
    {kind === 'github' || kind === 'json' || kind === 'feed' ? <>
      <Field label={kind === 'github' ? t('GitHub issue search') : kind === 'feed' ? t('Feed URL') : t('API URL')} value={source.url} code
        placeholder={kind === 'github' ? 'repo:nodejs/node is:issue is:open' : 'https://…'} onChange={url => change({url})} />
      {kind === 'json' ? <Field label={t('Data path')} value={source.path} placeholder="result.value" hint={t('Leave blank for the whole response.')} onChange={path => change({path})} /> : null}
      <Row title={t('Authentication')}>
        <Select<'none' | 'bearer' | 'header'> label={t('Authentication')} value={source.auth ?? 'none'} options={[{value: 'none', label: t('None')}, {value: 'bearer', label: t('Bearer token')}, {value: 'header', label: t('Custom header')}] as const}
          onChange={value => change({auth: value === 'none' ? undefined : value, header: undefined})} />
      </Row>
      {source.auth === 'header' ? <Field label={t('Header name')} value={source.header} placeholder="X-API-Key" onChange={header => change({header})} /> : null}
      {source.auth ? <Row title={t('Credential')} description={t('Stored separately on this Mac. Use a token or a 1Password reference (op://).')} isStacked>
        <input type="password" autoComplete="new-password" className="kit-input" aria-label={t('Credential')} placeholder={hasSaved && secret === undefined ? t('Saved ••••••••') : t('Enter credential')} value={secret ?? ''} onChange={event => setSecret(event.target.value || undefined)} />
        {hasSaved ? <button type="button" className="kit-button kit-button--ghost kit-button--sm" onClick={() => setSecret(secret === '' ? undefined : '')}>{secret === '' ? t('Keep saved credential') : t('Clear saved credential')}</button> : null}
      </Row> : null}
    </> : null}
  </>;
}

const intervals = [0, 1, 5, 15, 30, 60, 360, 1440];
function Schedule({spec, update}: Edit) {
  const {intervalMinutes, schedule} = spec;
  const [custom, setCustom] = useState(!intervals.includes(intervalMinutes));
  const choice = schedule !== undefined ? 'rule' : custom ? 'custom' : String(intervalMinutes);
  return <>
    <Row title={t('Refresh')}>
      <Select label={t('Refresh')} value={choice} options={[
        ...intervals.map(minutes => ({value: String(minutes), label: minutes === 0 ? t('Manually') : minutes === 1 ? t('Every minute') : minutes === 60 ? t('Hourly') : minutes === 360 ? t('Every 6 hours') : minutes === 1440 ? t('Daily') : t('Every {1} minutes', minutes)})),
        {value: 'custom', label: t('Custom interval')}, {value: 'rule', label: t('Recurring schedule')},
      ]} onChange={next => {
        setCustom(next === 'custom');
        if (next === 'rule') update({schedule: 'RRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0', intervalMinutes: 0});
        else update({schedule: undefined, intervalMinutes: next === 'custom' ? intervalMinutes || 10 : Number(next)});
      }} />
    </Row>
    {choice === 'rule' ? <Field label={t('Recurrence rule')} code rows={2} value={schedule} required onChange={schedule => update({schedule})} hint={t('Use an iCalendar RRULE. Times use your account time zone.')} /> : null}
    {choice === 'custom' ? <Row title={t('Minutes')}>
      <input type="number" className="kit-input" aria-label={t('Minutes')} min="0" step="any" required value={Number.isFinite(intervalMinutes) ? intervalMinutes : ''} onChange={event => update({intervalMinutes: event.target.valueAsNumber})} />
    </Row> : null}
  </>;
}

function Model({env, spec, update}: Edit & {env: Env}) {
  const models = useLoaded(async () => modelOptions(await env.daemon.query('models.listAvailable', {accountId: (await env.daemon.binding()).accountId}) as Available[]));
  const value = spec.model || (spec.instruction !== undefined ? 'default' : 'off');
  const options = [{value: 'off', label: t('Off')}, {value: 'default', label: t('Default model')}, ...models.value ?? []];
  if (spec.model && !options.some(item => item.value === spec.model)) options.push({value, label: value});
  return <>
    <Row title={t('Summarize changes')}>
      <ModelSelect label={t('Summarize changes')} value={value} options={options} onChange={next => update({
        model: next === 'off' || next === 'default' ? undefined : next,
        instruction: next === 'off' ? undefined : spec.instruction || t('Summarize the change in one sentence.'),
      })} />
    </Row>
    {models.failure ? <Row title={models.failure}><button type="button" className="kit-button kit-button--ghost" onClick={models.retry}>{t('Retry')}</button></Row> : null}
    {value !== 'off' ? <Field label={t('Instructions')} rows={2} required={value === 'default'} value={spec.instruction} onChange={instruction => update({instruction})} /> : null}
    <p className="wgt-note">{value === 'off' ? t('Updates use the source directly. No model calls.') : spec.source.kind === 'agent' ? t('Without published data, Aux runs these instructions on each refresh. Usage may apply.') : t('Only changed data goes to the selected model. Usage may apply.')}</p>
  </>;
}

export function Source({env, expanded, importing, ...edit}: Edit & Connection & {env: Env; expanded: boolean; importing?: boolean}) {
  const {spec, update} = edit;
  const live = spec.kind === 'clock' && spec.source.kind === 'clock';
  const advanced = <>
    <Schedule {...edit} />
    <Model env={env} {...edit} />
  </>;
  return <Group>
    <Fold title={t('Source')} value={sourceName(spec)} expanded={expanded}>
      <ConnectionRows {...edit} />
    </Fold>
    {live ? <>
      <Row title={t('Clock')} description={t('Live')} />
      <Fold title={t('Advanced')} expanded={!!(spec.intervalMinutes || spec.schedule || spec.model || spec.instruction)}>{advanced}</Fold>
    </> : advanced}
    <Fold title={t('Updates')} value={spec.paused ? t('Paused') : spec.notify ? t('Notifications on') : undefined} expanded={!!spec.paused}>
      {importing ? <Row title={t('Paused until you resume updates after installing')} /> : <Row title={t('Pause updates')}><Switch label={t('Pause updates')} isOn={!!spec.paused} onChange={paused => update({paused})} /></Row>}
      <Row title={t('Notify on changes')}><Switch label={t('Notify on changes')} isOn={!!spec.notify} onChange={notify => update({notify})} /></Row>
    </Fold>
  </Group>;
}
