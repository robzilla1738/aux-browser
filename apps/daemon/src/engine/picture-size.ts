import {modelFamily} from './model-tools.ts';

/** A provider's limits on one picture: its longest edge, its pixels, its shortest edge. */
export type PictureLimits = {maxEdge: number; maxPixels?: number; maxShort?: number};

/** The numbers in a model id after its family's name: `claude-opus-4-6-20260101` → opus [4, 6]; `gpt-5.5-sol` → [5, 5]. */
const versionOf = (id: string, after: RegExp): number[] => (id.match(after)?.[1] ?? '').split(/[.-]/).filter(part => /^\d{1,2}$/.test(part)).slice(0, 2).map(Number);
const atLeast = ([major = 0, minor = 0]: number[], [wantMajor, wantMinor]: [number, number]) => major > wantMajor || (major === wantMajor && minor >= wantMinor);

/** The chat's model's picture limits, or undefined where Aux does not know them (the tools keep their own size). */
export function pictureLimits(model: {id?: string; provider?: string; api?: string; inputLimits?: {images?: {resize?: {maxWidth?: number; maxHeight?: number}}}} | undefined): PictureLimits | undefined {
  if (!model?.id) return undefined;
  const id = model.id.slice(model.id.lastIndexOf('/') + 1).toLowerCase(), family = modelFamily({id, ...model.provider ? {provider: model.provider} : {}});
  if (family === 'claude') {
    const tier = id.match(/(opus|sonnet|haiku|fable|mythos)/)?.[1];
    if (!tier) return model.api === 'aux-provider-cli' ? {maxEdge: 1568, maxPixels: 1_150_000} : undefined;
    const version = versionOf(id, new RegExp(`${tier}-([\\d.-]+)`));
    if (!version.length && tier !== 'fable' && tier !== 'mythos') return model.api === 'aux-provider-cli' ? {maxEdge: 1568, maxPixels: 1_150_000} : undefined;
    const large = tier === 'fable' || tier === 'mythos' || atLeast(version, {opus: [4, 7], sonnet: [5, 0], haiku: [5, 5]}[tier] as [number, number]);
    return large ? {maxEdge: 2576, maxPixels: 4784 * 28 * 28} : {maxEdge: 1568, maxPixels: 1_150_000};
  }
  if (family === 'gpt') {
    const version = versionOf(id, /^gpt-([\d.]+)/);
    if (!version.length) return model.api === 'aux-provider-cli' ? {maxEdge: 2048, maxPixels: 2500 * 32 * 32} : undefined;
    // `original` goes to OpenAI's own API only (models/image-detail.ts); elsewhere high detail's 2,500 patches, in 2,048 px.
    if (atLeast(version, [5, 4]) && model.api !== 'openai-responses') return {maxEdge: 2048, maxPixels: 2500 * 32 * 32};
    if (atLeast(version, [5, 6])) return {maxEdge: 65_535, maxPixels: 30_000 * 32 * 32};
    if (atLeast(version, [5, 4])) return {maxEdge: 6000, maxPixels: 10_000 * 32 * 32};
    if (atLeast(version, [5, 2])) return {maxEdge: 2048, maxPixels: 6144 * 32 * 32};
    return {maxEdge: 2048, maxShort: 768};
  }
  // Meta Muse API models declare a 2000x2000 image resize ceiling in pi-ai's catalog (`inputLimits.images.resize`).
  if (family === 'muse') {
    const resize = model.inputLimits?.images?.resize;
    const edge = resize?.maxWidth && resize?.maxHeight ? Math.min(resize.maxWidth, resize.maxHeight) : 2000;
    return {maxEdge: edge};
  }
  // Gemini tiles high-res images cleanly up to 2048 px without excessive 4K Retina downscale drift.
  if (family === 'gemini') return {maxEdge: 2048, maxPixels: 2048 * 2048};
  // Local agent CLIs (Claude Code, Codex, Muse CLI, etc.) route images through their provider's ceiling;
  // cap unknown CLIs conservatively so 2880px+ Retina frames never silently downscale and shift pixel clicks.
  if (model.api === 'aux-provider-cli') return {maxEdge: 1568, maxPixels: 1_150_000};
  return undefined;
}

/** The longest edge, in pixels, a picture `width` × `height` (any unit: only its shape counts) may be taken at for it to
 * reach the model unscaled. */
export function pictureEdge(limits: PictureLimits, width: number, height: number): number {
  const ratio = width > 0 && height > 0 ? Math.max(width, height) / Math.min(width, height) : 1;
  return Math.floor(Math.min(limits.maxEdge, limits.maxPixels ? Math.sqrt(limits.maxPixels * ratio) : Infinity, limits.maxShort ? limits.maxShort * ratio : Infinity));
}
