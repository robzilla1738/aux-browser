// Pure metadata and display rules for generated and attached images, shared by turn folding, ChangedFiles, and ImageGenCard.tsx.
import {attachmentResults, isAttachmentTool} from '../attached-images.ts';
import type {RunItem, ToolStep} from '../rows.ts';
import {picturesOf} from '../steps.ts';
import {t} from '../../strings/t.ts';
import type {FileChange} from './changed-files.ts';

export type ImageShape = 'square' | 'landscape' | 'portrait';
export type GeneratedImageRef =
  | {kind: 'file'; path: string; mimeType?: string}
  | {kind: 'inline'; src: string; mimeType?: string};

export type ImageGenMeta = {
  shape: ImageShape;
  requestedCount: number;
  placeholderCount: number;
  isEdit: boolean;
  prompt: string;
  modelName: string;
  images: readonly GeneratedImageRef[];
};

const MAX_LOADING_FRAMES = 4;
const INLINE_EXTENSIONS: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'image/bmp': 'bmp',
};

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

function shapeOf(value: unknown): ImageShape {
  return value === 'landscape' || value === 'portrait' ? value : 'square';
}

function countOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.floor(value) : 1;
}

function imagesOf(step: ToolStep): GeneratedImageRef[] {
  if (isAttachmentTool(step.name)) {
    return step.result ? attachmentResults(step.result).map(({path, mimeType}) => ({kind: 'file', path, mimeType})) : [];
  }
  const details = step.result?.details;
  const saved = Array.isArray(details?.images) ? details.images : [];
  const refs: GeneratedImageRef[] = [];
  for (const item of saved) {
    if (!item || typeof item !== 'object') continue;
    const record = item as {path?: unknown; mimeType?: unknown};
    if (typeof record.path === 'string' && record.path.trim()) {
      refs.push({
        kind: 'file',
        path: record.path,
        ...(typeof record.mimeType === 'string' ? {mimeType: record.mimeType} : {}),
      });
    }
  }
  if (refs.length) return refs;
  return picturesOf(step).map(picture => ({
    kind: 'inline' as const,
    src: `data:${picture.mimeType};base64,${picture.data}`,
    mimeType: picture.mimeType,
  }));
}

/** Structured metadata for an image step, shared by the card and turn folding. */
export function imageGenMeta(step: ToolStep): ImageGenMeta {
  const args = step.arguments;
  const requestedCount = countOf(args.count);
  const details = step.result?.details;
  const modelName = text((details?.model as {name?: unknown} | undefined)?.name);
  return {
    shape: shapeOf(args.shape),
    requestedCount,
    placeholderCount: Math.min(requestedCount, MAX_LOADING_FRAMES),
    isEdit: Array.isArray(args.images) && args.images.length > 0,
    prompt: text(args.prompt),
    modelName,
    images: imagesOf(step),
  };
}

/** Whether an image step should render as an inline image card (and stay visible when the turn is folded). */
export function showsImageCard(step: ToolStep): boolean {
  if (isAttachmentTool(step.name)) return step.state === 'done' && imagesOf(step).length > 0;
  if (step.name !== 'generate_image') return false;
  if (step.state === 'running') return true;
  return step.state === 'done' && imagesOf(step).length > 0;
}

/** Whether the step has displayable image sources in this host context (inline base64 or readable chat files). */
export function canDisplayImageCard(step: ToolStep, hasFileReader: boolean): boolean {
  if (!showsImageCard(step)) return false;
  if (step.state === 'running') return true;
  return imagesOf(step).some(image => image.kind === 'inline' || hasFileReader);
}

/** Crisp status wording for the loading overlay. */
export function imageLoadingLabel(meta: Pick<ImageGenMeta, 'isEdit' | 'requestedCount'>): string {
  if (meta.isEdit) return meta.requestedCount > 1 ? t('Editing {1} images', meta.requestedCount) : t('Editing image');
  return meta.requestedCount > 1 ? t('Generating {1} images', meta.requestedCount) : t('Generating image');
}

/** Filename for saving an inline-only generated image, derived from its MIME type. */
export function inlineDownloadName(mimeType?: string): string {
  const key = mimeType?.split(';')[0]?.trim().toLowerCase() ?? '';
  return `image.${INLINE_EXTENSIONS[key] ?? 'png'}`;
}

function normalizeImagePath(filePath: string): string {
  const trimmed = filePath.trim().replaceAll('\\', '/').replace(/\/{2,}/g, '/');
  const stripped = trimmed.startsWith('/') ? trimmed : trimmed.replace(/^(?:\.\/)+/, '');
  return stripped.toLowerCase();
}

/** Whether `changePath` names a file already displayed inline by an `ImageGenCard` in the same turn. */
export function isInlineImagePath(changePath: string, inlinePaths: readonly string[]): boolean {
  const target = normalizeImagePath(changePath);
  if (!target) return false;
  const targetAbs = target.startsWith('/');
  for (const inlinePath of inlinePaths) {
    const candidate = normalizeImagePath(inlinePath);
    if (!candidate) continue;
    if (target === candidate) return true;
    const candidateAbs = candidate.startsWith('/');
    if (targetAbs !== candidateAbs) {
      const [abs, rel] = targetAbs ? [target, candidate] : [candidate, target];
      if (abs.endsWith(`/${rel}`)) return true;
    }
  }
  return false;
}

/** File paths of completed generated images that will actually render inline for `items`. */
export function displayedImagePathsOfItems(items: readonly RunItem[], hasFileReader: boolean): string[] {
  const paths: string[] = [];
  for (const item of items) {
    if (item.kind !== 'steps') continue;
    for (const step of item.steps) {
      if (step.kind !== 'tool' || step.state !== 'done' || !canDisplayImageCard(step, hasFileReader)) continue;
      for (const image of imageGenMeta(step).images) {
        if (image.kind === 'file') paths.push(image.path);
      }
    }
  }
  return paths;
}

/** Filters out turn file changes already rendered inline as generated image cards. */
export function withoutInlineImages(changes: readonly FileChange[], inlinePaths: readonly string[]): FileChange[] {
  if (!inlinePaths.length) return [...changes];
  return changes.filter(change => !isInlineImagePath(change.path, inlinePaths));
}
