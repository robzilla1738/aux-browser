import {Check, RotateCcw} from 'lucide-react';
import {WIDGET_APPEARANCE_CHOICES, WIDGET_APPEARANCE_COLORS, WIDGET_APPEARANCE_RANGES, type WidgetAppearance} from '../../../../../shared/widgets.ts';
import {t} from '../../../strings/t.ts';
import {widgetBackground, widgetDefaults, widgetPalette} from '../../../widgets/appearance.ts';
import {Group, Row, Select, Switch} from '../../kit/Kit.tsx';
import {HexColorField} from '../HexColorField.tsx';
import {isCalendar, type Edit} from './common.ts';
import {Fold} from './Fields.tsx';
import './appearance.css';

type Preset = NonNullable<WidgetAppearance['preset']>;
const presets: Record<Preset, string> = {
  auto: t('Auto'), plain: t('Plain'), orchid: t('Orchid'), lime: t('Lime'),
  glacier: t('Glacier'), ember: t('Ember'), ink: t('Ink'), pearl: t('Pearl'),
};

function Presets({spec, update}: Edit) {
  const active = spec.appearance?.preset ?? 'auto';
  const calendar = isCalendar(spec);
  const styled = Object.keys(spec.appearance ?? {}).some(key => !calendar || key !== 'clock') || spec.accent || spec.font || spec.density;
  function choose(preset: Preset) {
    // A palette changes the paint. Keep the user's geometry, typography and layout choices.
    const appearance = {...spec.appearance, preset};
    delete appearance.fill;
    for (const key of WIDGET_APPEARANCE_COLORS) delete appearance[key];
    update({appearance, accent: undefined});
  }
  return <div className="wgt-styles">
    <div className="wgt-between">
      <span className="settings-row__title">{t('Appearance')}</span>
      <button type="button" className="kit-button kit-button--ghost kit-button--sm" disabled={!styled}
        onClick={() => update({appearance: calendar ? {clock: 'calendar'} : undefined, accent: undefined, density: undefined, font: undefined})}>
        <RotateCcw size={14} />{t('Reset style')}
      </button>
    </div>
    <div className="wgt-presets" role="group" aria-label={t('Appearance')}>
      {WIDGET_APPEARANCE_CHOICES.preset.map(preset => {
        const sample = {...spec, appearance: {preset}, accent: undefined};
        const palette = widgetPalette(sample);
        const plain = widgetDefaults(sample).fill === 'default';
        return <button key={preset} type="button" aria-pressed={active === preset} onClick={() => choose(preset)}>
          <span className="wgt-swatch" style={{background: widgetBackground(sample), color: plain ? 'var(--aux-text)' : palette.foreground}}>
            <svg viewBox="0 0 112 58" aria-hidden="true" fill="none" stroke="currentColor" strokeLinecap="round">
              <path d="M14 15H38" strokeWidth="4" />
              <path d="M14 23H28" strokeWidth="3" opacity=".55" />
              <path d="M13 45C23 43 24 36 34 36S46 45 58 39S69 24 79 30S91 34 100 22"
                stroke={plain ? 'currentColor' : palette.accent} strokeWidth="2.5" />
            </svg>
            {active === preset && <Check className="wgt-selected" size={15} strokeWidth={3} aria-hidden />}
          </span>
          {presets[preset]}
        </button>;
      })}
    </div>
  </div>;
}

function Color({label, value, fallback, onChange}: {
  label: string; value?: string; fallback: string; onChange(color?: string): void;
}) {
  const reset = t('Reset {1}', label);
  return <Row title={label}>
    <HexColorField label={label} color={value ?? fallback} onMove={onChange} onSet={onChange}
      trailing={<button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" aria-label={reset}
        title={reset} disabled={!value} onClick={() => onChange(undefined)}><RotateCcw size={14} /></button>} />
  </Row>;
}

function Slider({label, field, value, unit, onChange}: {
  label: string; field: keyof typeof WIDGET_APPEARANCE_RANGES; value: number; unit: string; onChange(value: number): void;
}) {
  const [min, max] = WIDGET_APPEARANCE_RANGES[field];
  const text = value + unit;
  return <Row title={label}>
    <input type="range" className="settings-range" aria-label={label} aria-valuetext={text} min={min} max={max}
      step={1} value={value} onChange={event => onChange(event.currentTarget.valueAsNumber)} />
    <span className="settings-range__percentage" aria-hidden="true">{text}</span>
  </Row>;
}

export function Appearance({spec, update}: Edit) {
  const a = spec.appearance ?? {};
  const change = (fields: WidgetAppearance) => update({appearance: {...a, ...fields}});
  const defaults = widgetDefaults(spec);
  const palette = widgetPalette(spec);
  const fill = !a.fill || a.fill === 'default' ? defaults.fill : a.fill;
  const transparent = fill === 'transparent';
  const compact = spec.density === 'compact';
  const slider = (field: keyof typeof WIDGET_APPEARANCE_RANGES, label: string, unit: string, fallback: number = defaults[field]) =>
    <Slider field={field} label={label} value={a[field] ?? fallback} unit={unit} onChange={value => change({[field]: value})} />;
  return <Group>
    <Presets spec={spec} update={update} />
    {spec.kind === 'clock' && a.clock !== 'calendar' && <Row title={t('Clock face')}>
      <Select label={t('Clock face')} value={a.clock ?? 'digital'} options={[
        {value: 'digital', label: t('Digital')}, {value: 'analog', label: t('Analog')},
      ] as const} onChange={clock => change({clock})} />
    </Row>}
    {spec.kind === 'clock' && a.clock !== 'calendar' && <>
      <Row title={t('Time format')}>
        <Select label={t('Time format')} value={a.hourCycle ?? 'local'} options={[
          {value: 'local', label: t('System')}, {value: 'h12', label: t('12 hours')}, {value: 'h23', label: t('24 hours')},
        ] as const} onChange={hourCycle => change({hourCycle})} />
      </Row>
      <Row title={t('Seconds')}>
        <Select label={t('Seconds')} value={a.seconds ?? 'auto'} options={[
          {value: 'auto', label: t('Automatic')}, {value: 'on', label: t('Show')}, {value: 'off', label: t('Hide')},
        ] as const} onChange={seconds => change({seconds})} />
      </Row>
      <Row title={t('Show date')}>
        <Switch label={t('Show date')} isOn={a.date !== 'hide'} onChange={show => change({date: show ? 'show' : 'hide'})} />
      </Row>
    </>}
    {(spec.kind === 'trend' || (spec.kind === 'blocks' && spec.blocks?.some(block => block.kind === 'trend'))) && <Row title={t('Chart style')}>
      <Select label={t('Chart style')} value={a.chart ?? 'line'} options={[
        {value: 'line', label: t('Line')}, {value: 'bars', label: t('Bars')},
      ] as const} onChange={chart => change({chart})} />
    </Row>}
    <Fold title={t('Colors')}>
      <Row title={t('Fill')}>
        <Select label={t('Fill')} value={a.fill ?? 'default'} options={[
          {value: 'default', label: t('Default')}, {value: 'solid', label: t('Solid')},
          {value: 'gradient', label: t('Gradient')}, {value: 'glow', label: t('Glow')},
          {value: 'transparent', label: t('Transparent')},
        ] as const} onChange={fill => change({fill})} />
      </Row>
      {!transparent && <Color label={t('Background')} fallback={palette.background} value={a.background}
        onChange={background => change({background, ...(background && fill === 'default' ? {fill: 'solid'} : {})})} />}
      {(fill === 'glow' || fill === 'gradient') && <>
        <Color label={t('Secondary color')} fallback={palette.secondary} value={a.secondary} onChange={secondary => change({secondary})} />
        {slider('angle', t('Angle'), '°')}
      </>}
      {!transparent && slider('opacity', t('Background opacity'), '%')}
      <Color label={t('Text color')} fallback={palette.foreground} value={a.foreground} onChange={foreground => change({foreground})} />
      <Color label={t('Accent color')} fallback={palette.accent} value={spec.accent} onChange={accent => update({accent})} />
    </Fold>
    <Fold title={t('Typography')}>
      <Row title={t('Show title')}>
        <Switch label={t('Show title')} isOn={!a.hideTitle} onChange={show => change({hideTitle: !show})} />
      </Row>
      <Row title={t('Font')}>
        <Select label={t('Font')} value={spec.font ?? 'system'} options={[
          {value: 'system', label: t('System')}, {value: 'mono', label: t('Monospace')}, {value: 'serif', label: t('Serif')},
        ] as const} onChange={font => update({font})} />
      </Row>
      {slider('textScale', t('Text size'), '%')}
      {slider('weight', t('Font weight'), '')}
      <Row title={t('Alignment')}>
        <Select label={t('Alignment')} value={a.align ?? defaults.align} options={[
          {value: 'start', label: t('Start')}, {value: 'center', label: t('Center')}, {value: 'end', label: t('End')},
        ] as const} onChange={align => change({align})} />
      </Row>
    </Fold>
    <Fold title={t('Shape and spacing')}>
      <Row title={t('Spacing')}>
        <Select label={t('Spacing')} value={spec.density ?? 'comfortable'} options={[
          {value: 'comfortable', label: t('Comfortable')}, {value: 'compact', label: t('Compact')},
        ] as const} onChange={density => update({density})} />
      </Row>
      {slider('padding', t('Padding'), ' px', compact ? 10 : defaults.padding)}
      {slider('radius', t('Corner radius'), ' px')}
      {slider('borderWidth', t('Border width'), ' px', transparent ? 0 : defaults.borderWidth)}
      {(a.borderWidth ?? (transparent ? 0 : defaults.borderWidth)) > 0 &&
        <Color label={t('Border color')} fallback={defaults.borderColor} value={a.borderColor} onChange={borderColor => change({borderColor})} />}
      <Row title={t('Shadow')}>
        <Select label={t('Shadow')} value={a.shadow ?? defaults.shadow} options={[
          {value: 'none', label: t('None')}, {value: 'soft', label: t('Soft')},
          {value: 'lifted', label: t('Lifted')}, {value: 'glow', label: t('Glow')},
        ] as const} onChange={shadow => change({shadow})} />
      </Row>
    </Fold>
  </Group>;
}
