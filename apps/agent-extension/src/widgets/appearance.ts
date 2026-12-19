import type {CSSProperties} from 'react';
import type {WidgetAppearance, WidgetKind, WidgetSpec} from '../../../shared/widgets.ts';

type Preset = Exclude<WidgetAppearance['preset'], 'auto' | undefined>;
const automatic: Record<WidgetKind, Preset> = {
  clock: 'orchid', metric: 'lime', trend: 'glacier', weather: 'glacier',
  list: 'ink', text: 'pearl', blocks: 'ember', custom: 'plain',
};
const palettes = {
  orchid: ['#391147', '#ff92ef', '#fff6ff', '#ffc5fa'],
  lime: ['#0c170f', '#dbff42', '#fbfff2', '#ccfa7f'],
  glacier: ['#123051', '#65caff', '#f3fcff', '#a4e9ff'],
  ember: ['#64121b', '#ff914b', '#fff8ef', '#ffd3ac'],
  ink: ['#101524', '#384763', '#f3f6ff', '#aec8ff'],
  pearl: ['#f8f5f1', '#dcd6ef', '#272538', '#534473'],
  plain: ['#27282a', '#404245', '#ffffff', '#99c2ff'],
} as const;
function presetFor(spec: WidgetSpec): Preset {
  const preset = spec.appearance?.preset;
  return !preset || preset === 'auto' ? automatic[spec.kind] : preset;
}

export function widgetPalette(spec: WidgetSpec) {
  const [background, secondary, foreground, accent] = palettes[presetFor(spec)];
  const a = spec.appearance;
  return {
    background: a?.background ?? background, secondary: a?.secondary ?? secondary,
    foreground: a?.foreground ?? foreground, accent: spec.accent ?? accent,
  };
}

export function widgetDefaults(spec: WidgetSpec) {
  const preset = presetFor(spec);
  const a = spec.appearance;
  // Explicit paint belongs to the author. Unstyled cards follow the surrounding Space.
  const auto = (!a?.preset || a.preset === 'auto') && (!a?.fill || a.fill === 'default') &&
    !a?.background && !a?.secondary && !a?.foreground;
  const plain = !auto && preset === 'plain';
  return {
    auto, radius: auto ? 18 : plain ? 16 : 26, padding: 16, textScale: 100, weight: auto ? 550 : 500, angle: 145,
    borderWidth: 1, opacity: 100, shadow: plain ? 'none' : 'soft',
    align: spec.kind === 'metric' && !plain ? 'center' : 'start',
    fill: auto || plain ? 'default' : preset === 'ink' || preset === 'pearl' ? 'gradient' : 'glow',
    borderColor: preset === 'pearl' ? '#d4ccdd' : '#ffffff',
  } as const;
}

// Every layer uses validated colors. An opaque reading area stays between the
// luminous edges. Opacity belongs to the paint layer, never the text or controls.
export function widgetBackground(spec: WidgetSpec): string {
  const a = spec.appearance;
  const defaults = widgetDefaults(spec);
  const fill = !a?.fill || a.fill === 'default' ? defaults.fill : a.fill;
  const {background: base, secondary: light} = widgetPalette(spec);
  switch (fill) {
    case 'transparent': return 'transparent';
    case 'solid': return base;
    case 'gradient': return `linear-gradient(${a?.angle ?? defaults.angle}deg, ${base} 6%, ${light})`;
    case 'glow': {
      // Keep the side gutters quiet on cards that carry several lines of text.
      const centered = spec.kind === 'metric' && (a?.align ?? defaults.align) === 'center';
      const orchid = presetFor(spec) === 'orchid';
      const x = orchid || centered ? '50%' : '61%';
      const y = centered ? '50%' : '39%';
      const start = centered ? '30%' : '14%';
      const end = centered ? '78%' : '90%';
      return [
        `radial-gradient(ellipse farthest-corner at ${x} ${y}, ${base} ${start}, ${base}bc 57%, transparent ${end})`,
        `radial-gradient(ellipse 84% 65% at 50% 105%, ${light}, transparent)`,
        `radial-gradient(ellipse 98% 68% at 50% -19%, ${light}, transparent)`,
        `linear-gradient(${a?.angle ?? defaults.angle}deg, ${light}, ${base} 42%, ${light} 92%)`,
      ].join(',');
    }
    default: return 'var(--aux-surface-1)';
  }
}

export function widgetStyle(spec: WidgetSpec, mini: boolean): CSSProperties {
  const a = spec.appearance ?? {};
  const preset = presetFor(spec);
  const d = widgetDefaults(spec);
  const p = widgetPalette(spec);
  const plain = d.fill === 'default' && (!a.fill || a.fill === 'default');
  const clear = a.fill === 'transparent';
  const shadow = a.shadow ?? d.shadow;
  const scale = (a.textScale ?? d.textScale) / 100;
  const padding = a.padding ?? (spec.density === 'compact' ? 10 : d.padding);
  const radius = a.radius ?? d.radius;
  const transparent = plain || clear;
  return {
    '--aux-widget-paint': widgetBackground(spec),
    '--aux-widget-halo': p.secondary,
    '--aux-widget-opacity': (a.opacity ?? d.opacity) / 100,
    '--aux-widget-scale': mini ? Math.min(scale, 1.15) : scale,
    '--aux-widget-weight': a.weight ?? d.weight,
    '--aux-widget-body-weight': a.weight,
    '--aux-widget-ink': a.foreground ?? (transparent ? 'var(--aux-text)' : p.foreground),
    '--aux-widget-tint': spec.accent ?? (transparent || a.foreground || a.background || a.secondary ? 'currentColor' : p.accent),
    '--aux-widget-rim': a.borderColor ?? (clear ? 'transparent' : plain ? 'var(--aux-line-soft)' : d.borderColor + (preset === 'pearl' ? 'a8' : '38')),
    '--aux-widget-border': (a.borderWidth ?? (clear ? 0 : d.borderWidth)) + 'px',
    '--aux-widget-radius': (mini ? Math.round(radius * 0.55) : radius) + 'px',
    '--aux-widget-padding': (mini ? Math.round(padding * 0.45) : padding) + 'px',
    '--aux-widget-align': a.align ?? d.align,
    '--aux-widget-shadow': shadow === 'glow' ? `0 3px 20px ${p.secondary}52`
      : shadow === 'lifted' ? '0 8px 18px -4px #0004' : shadow === 'soft' && !clear ? 'var(--aux-shadow-sm)' : 'none',
  } as CSSProperties;
}
