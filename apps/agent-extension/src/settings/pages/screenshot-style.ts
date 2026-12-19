import {t} from '../../strings/t.ts';

export type Background = 'none' | 'space' | 'color' | 'backdrop';
export type Backdrop = 'mist' | 'dusk' | 'sea' | 'sand';
export type ScreenshotStyle = {padding: number; radius: number; background: Background; color: string; backdrop: Backdrop; shadow: boolean};

/** In points, as the page was on screen. */
export const MOST_PADDING = 160;
export const MOST_RADIUS = 64;
export const STYLE_DEFAULTS: ScreenshotStyle = {padding: 0, radius: 0, background: 'none', color: '#F5F5F7', backdrop: 'mist', shadow: true};
/** The room and corners a background is given when there is no room for it yet, as on the capture card. */
export const ROOM = {padding: 48, radius: 12};

const BACKGROUNDS: readonly Background[] = ['none', 'space', 'color', 'backdrop'];
const BACKDROPS: readonly Backdrop[] = ['mist', 'dusk', 'sea', 'sand'];

const held = (value: unknown, most: number, otherwise: number) => (typeof value === 'number' && !Number.isNaN(value) ? Math.min(most, Math.max(0, Math.round(value))) : otherwise);
const oneOf = <Value extends string>(value: unknown, values: readonly Value[], otherwise: Value): Value => (values.includes(value as Value) ? (value as Value) : otherwise);

/** A reply from the browser: each field held to its range, and whatever is missing or not understood is the default's. */
export function styleOf(reply: unknown): ScreenshotStyle {
  const dict = (reply && typeof reply === 'object' ? reply : {}) as Record<string, unknown>;
  return {
    padding: held(dict.padding, MOST_PADDING, STYLE_DEFAULTS.padding),
    radius: held(dict.radius, MOST_RADIUS, STYLE_DEFAULTS.radius),
    background: oneOf(dict.background, BACKGROUNDS, STYLE_DEFAULTS.background),
    color: typeof dict.color === 'string' && /^#[0-9A-F]{6}$/i.test(dict.color) ? dict.color.toUpperCase() : STYLE_DEFAULTS.color,
    backdrop: oneOf(dict.backdrop, BACKDROPS, STYLE_DEFAULTS.backdrop),
    shadow: typeof dict.shadow === 'boolean' ? dict.shadow : STYLE_DEFAULTS.shadow,
  };
}

/** No room and no corners: the picture exactly as it was taken. */
export const isPlain = (style: ScreenshotStyle) => style.padding === 0 && style.radius === 0;

/** The styles offered, in the capture card's order: the picture as captured, then each background. */
export type Choice = {key: string; label: string; background: Background; backdrop?: Backdrop; isPlain?: true};
export const CHOICES: readonly Choice[] = [
  {key: 'plain', label: t('As captured'), background: 'none', isPlain: true},
  {key: 'none', label: t('Transparent'), background: 'none'},
  {key: 'space', label: t('Space theme'), background: 'space'},
  {key: 'color', label: t('Color'), background: 'color'},
  {key: 'mist', label: t('Mist'), background: 'backdrop', backdrop: 'mist'},
  {key: 'dusk', label: t('Dusk'), background: 'backdrop', backdrop: 'dusk'},
  {key: 'sea', label: t('Sea'), background: 'backdrop', backdrop: 'sea'},
  {key: 'sand', label: t('Sand'), background: 'backdrop', backdrop: 'sand'},
];

/** The choice a style shows as chosen. */
export function choiceOf(style: ScreenshotStyle): Choice {
  if (isPlain(style)) return CHOICES[0]!;
  return CHOICES.find(choice => !choice.isPlain && choice.background === style.background && (style.background !== 'backdrop' || choice.backdrop === style.backdrop))!;
}

/** `style` with `choice`: a background keeps the style's own room, corners and shadow, and gets Aux's room and corners
 * when there is no room for it to show in. As captured takes the room and corners away. */
export function withChoice(style: ScreenshotStyle, choice: Choice): ScreenshotStyle {
  if (choice.isPlain) return {...style, padding: 0, radius: 0, background: 'none'};
  const next = {...style, background: choice.background, backdrop: choice.backdrop ?? style.backdrop};
  return next.padding === 0 && (isPlain(style) || choice.background !== style.background) ? {...next, padding: ROOM.padding, radius: next.radius || ROOM.radius} : next;
}

/** The backdrops' soft diagonal and pool of light, as aux_capture_style.cc paints them. */
const LOOKS: Record<Backdrop, [string, string, string, number]> = {
  mist: ['#EEF2F7', '#D7DFEA', '#C2CCDB', 0x66],
  dusk: ['#2B2F4D', '#554977', '#9A6A8C', 0x1f],
  sea: ['#0E3848', '#1C6674', '#6CADA7', 0x24],
  sand: ['#F6ECDF', '#ECD5BB', '#D9B592', 0x59],
};
export const backdropFill = (backdrop: Backdrop) => {
  const [from, middle, to, light] = LOOKS[backdrop];
  return `radial-gradient(circle at 20% 10%, rgb(255 255 255 / ${(light / 255).toFixed(2)}), transparent 80%), linear-gradient(135deg, ${from}, ${middle} 55%, ${to})`;
};

/** What a choice's swatch shows. The Space's own light is the page's: Settings wears the Space's theme. */
export function swatchFill(choice: Choice, style: ScreenshotStyle): string | undefined {
  if (choice.background === 'backdrop') return backdropFill(choice.backdrop!);
  if (choice.background === 'color') return style.color;
  if (choice.background === 'space') return 'linear-gradient(135deg, var(--aux-page), color-mix(in srgb, var(--aux-brand) 45%, var(--aux-page)))';
  return undefined;
}
