import {t} from '../../strings/t.ts';

export type Scheme = 'system' | 'light' | 'dark';
export type Mode = 'light' | 'dark';
export type Origin = 'leading' | 'center' | 'trailing';
export type Aura = {height: number; spread: number; glow: number; origin: Origin; rim: boolean};
type ModeColors = {colors: string[]; accent?: string};
/** The browser's token set, version 1. An absent key means "inherit"; the browser refuses keys it does not know. */
export type Tokens = {
  version?: 1;
  scheme?: Scheme;
  /** The first color; `tintStrength` comes with it. */
  tint?: string;
  tintStrength?: number;
  /** Two or three colors, the first equal to `tint`: ground, (halo,) core. */
  colors?: string[];
  /** A built-in theme's own shades for each mode. */
  modes?: {for?: string; light: ModeColors; dark: ModeColors};
  accent?: string;
  background?: string;
  material?: 'clear' | 'soft' | 'opaque';
  grain?: number;
  /** Absent is `aura`. */
  effect?: 'aura' | 'flat';
  /** Absent is AURA_DEFAULTS. */
  aura?: Aura;
};
export type Preset = {id: string; name: string; tokens: Tokens; shades?: Shades};
type Revision = number | string;
export type Shades = {light: string[]; dark: string[]};
/** `getThemeState` and the replies that carry it: `shades` paint `tokens` and `effectiveShades` the theme the window shows
 * now (a preview's), each as the browser paints them. */
export type ThemeState = {success?: boolean; error?: string; revision?: Revision; tokens: Tokens; shades?: Shades; effectiveTokens?: Tokens; effectiveShades?: Shades; presets: Preset[]; highContrast?: boolean; reducedTransparency?: boolean; nativeScheme?: 0 | 1 | 2};
/** `getProfileTheme`: the built-in themes, each with its tokens and the shades it paints in each mode. */
export type ProfileTheme = {success: boolean; selected: number; presets: {name: string; color?: string; tokens: Tokens; shades: Shades}[]; defaultName: string; defaultColor?: string; defaultShades?: Shades; spaceHasTheme?: boolean};

export const PREVIEW_DELAY_MS = 140;
export const PREVIEW_RENEW_MS = 30_000;
/** The tint strength of a theme whose colors were picked by hand (the native picker's kDefaultIntensity). */
export const CUSTOM_TINT_STRENGTH = 1;
export const AURA_DEFAULTS: Aura = {height: 0.53, spread: 1, glow: 0.36, origin: 'center', rim: true};
export const MAX_COLORS = 3;
export const MAX_SAVED_THEMES = 32;
const FILE_LIMIT_BYTES = 4 * 1024;
/** What a gallery tile changes; everything else is the person's. */
const COLOR_KEYS = ['tint', 'tintStrength', 'colors', 'modes', 'accent'] as const;

const round2 = (value: number) => Math.round(value * 100) / 100;
const without = (tokens: Tokens, ...keys: (keyof Tokens)[]): Tokens => Object.fromEntries(Object.entries(tokens).filter(([key]) => !keys.includes(key as keyof Tokens))) as Tokens;
/** JSON with sorted keys, so two token sets compare by what they hold. */
const stable = (value: unknown): string =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable((value as Record<string, unknown>)[key])}`).join(',')}}` : JSON.stringify(value) ?? 'null';

export const auraOf = (tokens: Tokens): Aura => ({...AURA_DEFAULTS, ...tokens.aura});
export const effectOf = (tokens: Tokens): 'aura' | 'flat' => tokens.effect ?? 'aura';

/** A gallery tile chosen: a built-in changes only its colors (keeping mode, grain, background, material, effect and aura),
 * whereas a saved custom theme restores its full saved look while keeping only the current mode. The Default tile has no
 * colors, so choosing it takes them away. */
export function chooseTile(current: Tokens, tile: Tokens, isSaved = false): Tokens {
  if (isSaved) {
    return {...without(tile, 'scheme'), ...(current.scheme !== undefined ? {scheme: current.scheme} : {}), version: 1};
  }
  const colors = Object.fromEntries(COLOR_KEYS.filter(key => tile[key] !== undefined).map(key => [key, tile[key]]));
  return {...without(current, ...COLOR_KEYS), ...colors, version: 1};
}

const canonicalLook = (tokens: Tokens): string => {
  const tint = tokens.tint?.toUpperCase();
  const accent = tokens.accent?.toUpperCase();
  return stable({
    tint,
    tintStrength: tokens.tintStrength !== undefined ? round2(tokens.tintStrength) : undefined,
    colors: tokens.colors?.map(color => color.toUpperCase()),
    modes: tokens.modes,
    accent: accent && accent !== tint ? accent : undefined,
    background: tokens.background?.toUpperCase(),
    material: tokens.material,
    effect: effectOf(tokens),
    grain: (tokens.grain ?? 0) >= 0.01 ? round2(tokens.grain ?? 0) : 0,
    aura: auraOf(tokens),
  });
};

/** The tile a theme is: built-ins match by colors and shades (a built-in's tint strength may have been moved); saved
 * custom themes match on their full saved look (excluding mode). */
export const isTile = (current: Tokens, tile: Tokens, isSaved = false): boolean =>
  isSaved ? canonicalLook(current) === canonicalLook(tile) : stable([current.tint, current.colors, current.modes]) === stable([tile.tint, tile.colors, tile.modes]);

export type Tile = {key: string; name: string; tokens: Tokens; shades?: Shades | undefined; saved?: Preset | undefined};

/** The gallery: the default theme, the built-in ones, the person's saved themes, and the theme in use when it is none of
 * them (colors picked by hand and not saved). */
export function galleryOf(profile: ProfileTheme, saved: readonly Preset[], current: Tokens, currentShades?: Shades): Tile[] {
  const tiles: Tile[] = [
    {key: 'default', name: profile.defaultName, tokens: {version: 1}, shades: profile.defaultShades},
    ...profile.presets.map((preset, index) => ({key: `preset:${index}`, name: preset.name, tokens: preset.tokens, shades: preset.shades})),
    ...saved.map(preset => ({key: `saved:${preset.id}`, name: preset.name, tokens: preset.tokens, shades: preset.shades, saved: preset})),
  ];
  const matches = tiles.some(tile => isTile(current, tile.tokens, Boolean(tile.saved)));
  return current.tint && !matches ? [...tiles, {key: 'custom', name: t('Custom'), tokens: current, shades: currentShades}] : tiles;
}

/** Colors edited by hand, as the native picker's Customized(): a built-in theme becomes a custom one (its shades and
 * accent go, at the custom tint strength); a custom one keeps its tint strength. */
export function withColors(tokens: Tokens, colors: readonly string[]): Tokens {
  const {modes, ...rest} = without(tokens, 'accent', 'colors');
  return {...rest, version: 1, tint: colors[0]!, tintStrength: modes || rest.tintStrength === undefined ? CUSTOM_TINT_STRENGTH : rest.tintStrength, ...(colors.length > 1 ? {colors: [...colors]} : {})};
}

/** One aura setting changed; all five are written, and none while they are the defaults. */
export function withAura(tokens: Tokens, change: Partial<Aura>): Tokens {
  const aura = {...auraOf(tokens), ...change};
  const rest = without(tokens, 'aura');
  return (Object.keys(AURA_DEFAULTS) as (keyof Aura)[]).every(key => aura[key] === AURA_DEFAULTS[key]) ? rest : {...rest, aura};
}

export const withEffect = (tokens: Tokens, effect: 'aura' | 'flat'): Tokens => (effect === 'aura' ? without(tokens, 'effect') : {...tokens, effect});
export const withGrain = (tokens: Tokens, grain: number): Tokens => (grain < 0.01 ? without(tokens, 'grain') : {...tokens, grain: round2(grain)});
export const withTintStrength = (tokens: Tokens, strength: number): Tokens => ({...tokens, tintStrength: round2(strength)});

/** The colors the editor shows and edits: what the window paints now. A built-in or the default theme shows its shades in
 * the mode showing; a custom theme its own colors. */
export function editableColors(tokens: Tokens, mode: Mode, shades: Shades | undefined, defaultColor = '#4B5160'): string[] {
  if (tokens.tint && !tokens.modes) return tokens.colors ?? [tokens.tint];
  return shades?.[mode]?.length ? shades[mode] : (tokens.modes?.[mode].colors ?? [defaultColor]);
}

/** What the browser's shades of a theme depend on: its colors, their strength and the effect. */
export const shadeKey = (tokens: Tokens): string => stable([tokens.tint, tokens.tintStrength, tokens.colors, tokens.modes, tokens.background, tokens.effect]);

/** The plain ground a custom theme's colors tint until the browser's own shades of it arrive, by mode. */
const PLAIN = {light: '#F6F6F7', dark: '#151517'};
const ORIGIN_X = {leading: '0%', center: '50%', trailing: '100%'};

/** How much of a custom color each light keeps over the plain ground: the ground takes the tint strength, held near plain
 * so text reads on it; the halo and core carry the color, and the aura's glow sets their strength (3a). */
const customWeights = (strength: number) => [strength * 0.3, 0.85, 1];

/** Ground, halo and core in a mode: a theme's shades where the browser gave them, else its own colors tinting the plain
 * ground at its tint strength. One color is flat; with two the halo is halfway between. */
function lightsIn(tile: {tokens: Tokens; shades?: Shades | undefined}, mode: Mode): string[] {
  const {tokens, shades} = tile;
  const designed = shades?.[mode]?.length ? shades[mode] : tokens.modes?.[mode].colors;
  const colors = designed ?? (tokens.tint ? (tokens.colors ?? [tokens.tint]) : [PLAIN[mode]]);
  const [ground, ...rest] = colors as [string, ...string[]];
  const core = rest.at(-1) ?? ground;
  const lights = [ground, rest.length > 1 ? rest[0]! : `color-mix(in oklab, ${ground}, ${core})`, core];
  if (designed || !tokens.tint) return lights;
  const weights = customWeights(tokens.tintStrength ?? CUSTOM_TINT_STRENGTH);
  return lights.map((light, index) => `color-mix(in oklab, ${light} ${Math.round(weights[index]! * 100)}%, ${PLAIN[mode]})`);
}

/** The CSS a tile or the preview paints a theme's light with (settings.css `.settings-theme-light`): its colors in both
 * modes, and the shape of the light from `look`, the theme in use, since choosing a tile keeps that. */
export function lightStyle(tile: {tokens: Tokens; shades?: Shades | undefined}, look: Tokens): Record<string, string> {
  const [light, dark] = [lightsIn(tile, 'light'), lightsIn(tile, 'dark')] as [string[], string[]];
  const aura = auraOf(look);
  const both = (index: number) => `light-dark(${light[index]}, ${dark[index]})`;
  return {
    '--aux-theme-ground': both(0), '--aux-theme-halo': both(1), '--aux-theme-core': both(2),
    '--aux-aura-x': ORIGIN_X[aura.origin], '--aux-aura-height': String(aura.height), '--aux-aura-spread': String(aura.spread), '--aux-aura-glow': String(aura.glow),
    '--aux-theme-grain': String(look.grain ?? 0),
  };
}

/** The roles of one, two or three colors: the first is the ground, the last the core. */
export const colorRoles = (count: number): string[] => (count === 1 ? [t('Color')] : count === 2 ? [t('Ground'), t('Core')] : [t('Ground'), t('Halo'), t('Core')]);

/** `#rgb`, `rgb`, `#rrggbb` or `rrggbb` as `#RRGGBB`, else undefined. */
export function normalizeHex(text: string): string | undefined {
  const hex = text.trim().replace(/^#/, '');
  if (/^[0-9a-f]{3}$/i.test(hex)) return `#${[...hex].map(digit => digit + digit).join('')}`.toUpperCase();
  return /^[0-9a-f]{6}$/i.test(hex) ? `#${hex}`.toUpperCase() : undefined;
}

const channels = (hex: string) => [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16));
const toHex = (values: number[]) => `#${values.map(value => Math.round(Math.min(255, Math.max(0, value))).toString(16).padStart(2, '0')).join('')}`.toUpperCase();

/** A color to add: with two, the halo halfway between ground and core; with one, a brighter core a little round the hue. */
export function addedColor(colors: readonly string[]): {colors: string[]; index: number} {
  if (colors.length >= 2) {
    const [ground, core] = [channels(colors[0]!), channels(colors.at(-1)!)];
    return {colors: [colors[0]!, toHex(ground.map((value, i) => (value + core[i]!) / 2)), colors.at(-1)!], index: 1};
  }
  const [r, g, b] = channels(colors[0]!) as [number, number, number];
  // Round the hue by a twelfth (r→g→b) and lift it toward a lit, saturated color.
  const turned = [r * 0.75 + b * 0.25, g * 0.75 + r * 0.25, b * 0.75 + g * 0.25];
  const peak = Math.max(...turned, 1);
  return {colors: [colors[0]!, toHex(turned.map(value => (value / peak) * 235))], index: 1};
}

/** An imported file's tokens, or why it is refused. The browser is the authority on what a token may hold. */
export function importedTokens(text: string, byteLength: number): Tokens {
  if (byteLength >= FILE_LIMIT_BYTES) throw new Error(t('Choose an Aux theme file smaller than 4 KiB.'));
  let file: unknown;
  try {
    file = JSON.parse(text);
  } catch {
    file = undefined;
  }
  const preset = file as {format?: unknown; version?: unknown; tokens?: unknown} | undefined;
  const isPreset = preset !== undefined && preset !== null && typeof preset === 'object' && Object.keys(preset).sort().join() === 'format,tokens,version' && preset.format === 'aux-theme' && preset.version === 1 && typeof preset.tokens === 'object' && preset.tokens !== null;
  if (!isPreset) throw new Error(t('This is not an Aux theme file.'));
  return preset.tokens as Tokens;
}

export const exportedFile = (tokens: Tokens): string => JSON.stringify({format: 'aux-theme', version: 1, tokens}, null, 2);

/** The browser's scheme number as this app's theme. */
export const schemeOf = (nativeScheme: number | undefined): Scheme => (nativeScheme === 1 ? 'light' : nativeScheme === 2 ? 'dark' : 'system');

type Reply = {success?: boolean; error?: string; revision?: Revision};
type Calls = Record<string, ((...input: never[]) => unknown) | undefined>;
export type Applied = Reply & {tokens: Tokens; nativeScheme?: 0 | 1 | 2};

/**
 * The browser's theme calls, one after another in the order made. Every change after the first sends the current
 * `revision` (a read or a cancel takes none), and a reply with one makes it current; a reply that says it failed is a failure, and later calls still run.
 * A dragged control previews (`preview`, 140 ms after its last move, renewed every 30 s while it stays unsaved) and its
 * release applies; leaving with a preview that was never applied cancels it, after any preview still on its way.
 */
/** Which theme the editor changes: the default every Space follows, or the theme of this window's Space, where it has
 * its own (the one the window shows). */
export type ThemeScope = 'default' | 'space';

export function themeEditor(api: Calls, onPreviewFailure: (error: unknown) => void, onShades: () => void = () => {}, scope: () => ThemeScope = () => 'default') {
  let revision: Revision | undefined;
  // The browser's shades of every theme a reply has named, so a custom or dragged theme paints as the window does.
  const known = new Map<string, Shades>();
  const remember = (reply: Partial<ThemeState> | undefined) => {
    const before = known.size;
    const learn = (tokens: Tokens | undefined, shades: Shades | undefined) => (tokens && shades ? known.set(shadeKey(tokens), shades) : undefined);
    learn(reply?.tokens, reply?.shades);
    learn(reply?.effectiveTokens, reply?.effectiveShades);
    for (const preset of reply?.presets ?? []) learn(preset.tokens, preset.shades);
    if (known.size !== before) onShades();
  };
  let isLoaded = false;
  let isPreviewing = false;
  let draft: Tokens = {};
  let delay: ReturnType<typeof setTimeout> | undefined;
  let renew: ReturnType<typeof setInterval> | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  const run = <Answer extends Reply>(name: string, input?: Record<string, unknown>): Promise<Answer> => {
    const result = queue.then(async () => {
      if (!isLoaded && name !== 'getThemeState') throw new Error(t('Theme editor is not ready.'));
      const send = api[name] as ((...input: unknown[]) => unknown) | undefined;
      if (!send) throw new Error(t('Could not update the theme.'));
      // A change carries the current revision; a read or a cancel carries none. The Space's theme is named on every call.
      const changed = input && revision !== undefined ? {...input, revision} : input;
      const request = scope() === 'space' ? {...changed, scope: 'space'} : changed;
      const reply = (await send(...(request ? [request] : []))) as Answer | undefined;
      if (reply?.success === false) throw new Error(reply.error || t('Could not update the theme.'));
      if (reply?.revision !== undefined) revision = reply.revision;
      remember(reply as Partial<ThemeState> | undefined);
      return reply as Answer;
    });
    queue = result.catch(() => {});
    return result;
  };
  const stop = () => {
    clearTimeout(delay);
    clearInterval(renew);
    delay = renew = undefined;
    isPreviewing = false;
  };
  const sendPreview = () => void run('previewTheme', {tokens: draft}).catch(onPreviewFailure);
  return {
    get isPreviewing() {
      return isPreviewing;
    },
    shadesOf: (tokens: Tokens): Shades | undefined => known.get(shadeKey(tokens)),
    load: async () => {
      const state = await run<ThemeState & Reply>('getThemeState');
      isLoaded = true;
      return state;
    },
    preview(tokens: Tokens) {
      draft = tokens;
      isPreviewing = true;
      clearTimeout(delay);
      delay = setTimeout(() => {
        sendPreview();
        renew ??= setInterval(sendPreview, PREVIEW_RENEW_MS);
      }, PREVIEW_DELAY_MS);
    },
    apply: (tokens: Tokens) => (stop(), run<Applied>('applyTheme', {tokens})),
    reset: () => (stop(), run<Applied>('resetTheme', {})),
    save: (name: string, tokens: Tokens, id?: string, index?: number) =>
      run<ThemeState & Reply>('saveThemePreset', {
        name,
        tokens,
        ...(id ? {id} : {}),
        ...(index !== undefined ? {index} : {}),
      }),
    remove: (id: string) => run<ThemeState & Reply>('deleteThemePreset', {id}),
    exportPreset: (tokens: Tokens) => run<Reply & {preset: {tokens: Tokens}}>('exportThemePreset', {tokens}),
    leave() {
      const wasPreviewing = isPreviewing;
      stop();
      if (wasPreviewing) void run('cancelTheme').catch(() => {});
    },
  };
}
export type ThemeEditor = ReturnType<typeof themeEditor>;
