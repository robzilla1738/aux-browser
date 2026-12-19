import {Plus} from 'lucide-react';
import type {WidgetDock, WidgetAction, WidgetBlock, WidgetKind} from '../../../../../shared/widgets.ts';
import {t} from '../../../strings/t.ts';
import {useLoaded, type Env} from '../../env.ts';
import {Group, Row, Select, Switch} from '../../kit/Kit.tsx';
import {split, type Routine} from '../routines.ts';
import {spaceLabel, type SpacesList} from '../spaces.ts';
import {Appearance} from './Appearance.tsx';
import {isCalendar, type Edit} from './common.ts';
import {Field, Fold, MoveControls} from './Fields.tsx';

type LayoutKind = WidgetKind | 'calendar';
const layouts: Record<LayoutKind, string> = {
  metric: t('Value'), trend: t('Trend'), list: t('List'), weather: t('Weather'), clock: t('Clock'), calendar: t('Calendar'),
  text: t('Text'), blocks: t('Visual blocks'), custom: t('Custom code'),
};
const blockTypes: Record<WidgetBlock['kind'], string> = {
  value: t('Value'), text: t('Text'), trend: t('Trend'), list: t('List'), image: t('Image'), progress: t('Progress'), table: t('Table'),
};
const actionTypes: Record<WidgetAction['kind'], string> = {
  url: t('Open URL'), chat: t('Start chat'), refresh: t('Refresh'), routine: t('Run routine'),
};
const choices = <Key extends string,>(labels: Record<Key, string>) => (Object.keys(labels) as Key[]).map(value => ({value, label: labels[value]}));

export function Placement({spec, update, env}: Edit & {env: Env}) {
  const spaces = useLoaded(async () => (await env.daemon.query('spaces.list', {accountId: (await env.daemon.binding()).accountId}) as SpacesList).spaces);
  const options = [{value: '', label: t('All Spaces')}, ...(spaces.value ?? []).map(space => ({value: space.spaceId, label: spaceLabel(space)}))];
  if (spec.spaceId && !options.some(option => option.value === spec.spaceId)) options.push({value: spec.spaceId, label: spec.spaceId});
  return <Group>
    <Row title={t('Show on New Tab')}><Switch label={t('Show on New Tab')} isOn={spec.pins.home} onChange={home => update({pins: {...spec.pins, home}})} /></Row>
    {spec.pins.home && <Row title={t('Position')} description={t('Use Arrange on New Tab to drag and resize.')}>
      <Select label={t('Position')} value={spec.position?.dock ?? 'below'} options={choices<WidgetDock>({
        below:t('Below search'), top:t('Top'), bottom:t('Bottom'), left:t('Left'), right:t('Right'), free:t('Custom position'),
      })} onChange={dock => update({position:{...spec.position, dock}})} />
    </Row>}
    <Row title={t('Show in Mini')}><Switch label={t('Show in Mini')} isOn={spec.pins.mini} onChange={mini => update({pins: {...spec.pins, mini}})} /></Row>
    <Row title={t('Space')} description={spaces.failure}>
      {spaces.failure ? <button type="button" className="kit-button kit-button--ghost" onClick={spaces.retry}>{t('Retry')}</button> : null}
      <Select label={t('Space')} value={spec.spaceId ?? ''} options={options} onChange={spaceId => update({spaceId: spaceId || undefined})} />
    </Row>
  </Group>;
}

function moveItem<Item>(items: Item[], index: number, by: number) {
  const copy = items.slice();
  copy.splice(index + by, 0, ...copy.splice(index, 1));
  return copy;
}

function Blocks({spec, update}: Edit) {
  const {blocks = []} = spec;
  return <>
    {blocks.map((block, index) => {
      const label = t('Block {1}', index + 1);
      const change = (part: Partial<WidgetBlock>) => update({blocks: blocks.map((item, i) => i === index ? {...item, ...part} : item)});
      return <div key={index} className="wgt-item">
        <Row title={label}><MoveControls label={label} index={index} count={blocks.length}
          remove={() => update({blocks: blocks.filter((_, i) => i !== index)})} move={by => update({blocks: moveItem(blocks, index, by)})} /></Row>
        <Row title={t('Display')}><Select label={t('Display')} value={block.kind} options={choices(blockTypes)} onChange={kind => change({kind})} /></Row>
        <Field label={t('Label')} value={block.label} onChange={label => change({label})} />
        <Field label={t('Field path')} hint={t('Leave blank for all data.')} placeholder="result.value" value={block.path} onChange={path => change({path})} />
        <Field label={t('Unit')} value={block.unit} onChange={unit => change({unit})} />
      </div>;
    })}
    <button type="button" className="kit-button kit-button--ghost wgt-add" onClick={() => update({blocks: [...blocks, {kind: 'value', path: ''}]})}><Plus size={15} />{t('Add block')}</button>
  </>;
}

function RoutineTarget({env, target, onChange}: {env: Env; target?: string; onChange(id: string): void}) {
  const read = useLoaded(async () => split(await env.daemon.query('routines.list', {accountId: (await env.daemon.binding()).accountId}) as Routine[]).mine);
  const options = (read.value ?? []).map(r => ({value: r.id, label: r.name}));
  if (target && !options.some(each => each.value === target)) options.push({value: target, label: target});
  return <Row title={t('Routine')} description={read.failure ?? (read.value && !options.length ? t('Create a routine in Settings to connect it here.') : undefined)}>
    {read.failure ? <button type="button" className="kit-button kit-button--ghost" onClick={read.retry}>{t('Retry')}</button> : null}
    <Select label={t('Routine')} options={options} value={target} onChange={onChange} placeholder={t('Choose routine')} />
  </Row>;
}

function Actions({env, spec, update}: Edit & {env: Env}) {
  const {actions = []} = spec;
  return <Fold title={t('Actions')} value={actions.map(each => each.label).join(' · ')}>
    {actions.map((action, index) => {
      const label = t('Action {1}', index + 1);
      const change = (part: Partial<WidgetAction>) => update({actions: actions.map((item, i) => i === index ? {...item, ...part} : item)});
      const onChange = (target: string) => change({target});
      return <div key={index} className="wgt-item">
        <Row title={label}><MoveControls label={label} index={index} count={actions.length}
          remove={() => update({actions: actions.filter((_, i) => i !== index)})} move={by => update({actions: moveItem(actions, index, by)})} /></Row>
        <Row title={t('On click')}><Select label={t('On click')} value={action.kind} options={choices(actionTypes)}
          onChange={kind => change({kind, target: undefined, label: action.label === actionTypes[action.kind] ? actionTypes[kind] : action.label})} /></Row>
        <Field label={t('Button label')} value={action.label} required onChange={label => change({label})} />
        {action.kind === 'url' ? <Field label={t('URL')} code required value={action.target} onChange={onChange} placeholder="https://…" /> : null}
        {action.kind === 'chat' ? <Field label={t('Chat prompt')} rows={3} required value={action.target} onChange={onChange} /> : null}
        {action.kind === 'routine' ? <RoutineTarget env={env} target={action.target} onChange={onChange} /> : null}
      </div>;
    })}
    <button type="button" className="kit-button kit-button--ghost wgt-add" onClick={() => update({actions: [...actions, {kind: 'refresh', label: t('Refresh')}]})}><Plus size={15} />{t('Add action')}</button>
  </Fold>;
}

export function Layout({env, spec, update, expanded}: Edit & {env: Env; expanded: boolean}) {
  const layout = isCalendar(spec) ? 'calendar' : spec.kind;
  function chooseLayout(kind: LayoutKind) {
    if (kind === 'calendar' || kind === 'clock') {
      const clock = kind === 'calendar' ? 'calendar' : spec.appearance?.clock === 'analog' ? 'analog' : 'digital';
      update({kind: 'clock', appearance: {...spec.appearance, clock}});
    } else {
      update({kind, ...(kind === 'blocks' && !spec.blocks?.length ? {blocks: [{kind: 'value', path: ''}]} : {})});
    }
  }
  return <>
    <Group>
      <Fold title={t('Layout')} value={layouts[layout]} expanded={expanded}>
        <Field label={t('Name')} value={spec.title} required onChange={title => update({title})} />
        <Row title={t('Layout')}>
          <Select label={t('Layout')} value={layout} options={choices(layouts)} onChange={chooseLayout} />
        </Row>
        {spec.kind === 'blocks' ? <Blocks spec={spec} update={update} /> : null}
        {spec.kind === 'custom' ? <>
          <Field label={t('HTML, CSS and JavaScript')} hint={t('Use window.widgetData to read data and localStorage to save edits. Code runs offline. Preview edits are temporary.')} rows={10} code value={spec.html} onChange={html => update({html})} />
          <Field label={t('Mini code')} hint={t('Leave blank to reuse the New Tab layout.')} rows={5} code value={spec.compactHtml} onChange={compactHtml => update({compactHtml})} />
        </> : null}
        <Row title={t('Size')}><Select label={t('Size')} value={spec.size} options={choices({small: t('Small'), medium: t('Medium'), wide: t('Wide'), large: t('Large')})} onChange={size => update({size})} /></Row>
        {spec.kind !== 'clock' && <Field label={t('Unit')} value={spec.unit} placeholder={t('Optional')} onChange={unit => update({unit})} />}
      </Fold>
      <Actions env={env} spec={spec} update={update} />
    </Group>
    <Appearance spec={spec} update={update} />
  </>;
}
