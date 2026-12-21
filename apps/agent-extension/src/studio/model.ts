export type Hidden = {selector: string; label: string; count: number; paused?: boolean; path?: string; frame?: string; page?: string; zap?: string; hosts?: string[]};
export const fonts = {
  original: '', system: 'system-ui, sans-serif', rounded: 'ui-rounded, system-ui',
  serif: 'ui-serif, Georgia, serif', mono: 'ui-monospace, Menlo, monospace',
};
export const initial = {
  enabled: true, hidden: [] as Hidden[], brightness: 100, contrast: 100, saturation: 100, hue: 0,
  size: 100, spacing: 0, font: 'original' as keyof typeof fonts,
  text: '', background: '', accent: '', css: '', javascript: '',
};
export type Style = typeof initial;
export type Adjustment = Pick<Style, 'brightness' | 'contrast' | 'saturation' | 'hue' | 'size' | 'spacing'>;
export const previewChannel = 'aux.siteStudio.preview';
export const keyFor = (origin: string) => 'aux.siteStudio.v1:' + origin;

// Icon fonts draw their glyphs from letters, so another typeface breaks them.
const icons = '[class*="icon" i],[class*="material-symbols"],.fa,.fas,.far,.fab,.fal,.fad,[class^="fa-"],[class*=" fa-"],.bi,.ti,.ph';

/** `rootSize` is the site's own root text size in pixels, which `size` scales. */
export function stylesheet(s: Style, rootSize: number) {
  if (!s.enabled) return '';
  const rules: string[] = [];
  const filter = [
    s.brightness !== 100 && 'brightness(' + s.brightness + '%)',
    s.contrast !== 100 && 'contrast(' + s.contrast + '%)',
    s.saturation !== 100 && 'saturate(' + s.saturation + '%)',
    s.hue && 'hue-rotate(' + s.hue + 'deg)',
  ].filter(Boolean).join(' ');
  if (filter) rules.push(':root{filter:' + filter + ' !important}');
  if (s.size !== 100) rules.push(':root{font-size:' + rootSize * s.size / 100 + 'px !important}');
  if (s.spacing) rules.push('body :is(p,li,blockquote,dd,article){line-height:' + s.spacing + ' !important}');
  if (fonts[s.font]) rules.push('body,body :where(*:not(svg *,code,pre,pre *,' + icons + ',[aria-hidden="true"])){font-family:' + fonts[s.font] + ' !important}');
  if (s.background) rules.push('html,body,main,article,[role=main]{background-color:' + s.background + ' !important}');
  if (s.text) rules.push('body,main,article,:is(p,h1,h2,h3,h4,h5,h6,blockquote,li){color:' + s.text + ' !important}');
  if (s.accent) rules.push(':root{accent-color:' + s.accent + '}a:any-link,a:any-link *{color:' + s.accent + ' !important}');
  if (s.css.trim()) rules.push(s.css);
  return rules.join('\n');
}
