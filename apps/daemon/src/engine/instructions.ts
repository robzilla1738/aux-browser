import {applyPatch, createTwoFilesPatch} from 'diff';
import {instructionsUpdateText} from '../prompts/system.ts';

export const INSTRUCTIONS_UPDATE_KIND = 'instructions_update';
export const INSTRUCTIONS_BOUNDARY_KIND = 'instructions_boundary';

export type Sections = {order: string[]; texts: Record<string, string>};
export type InstructionUpdateMetadata = {
  order: string[];
  texts: Record<string, string>;
  /** Optional unified-diff patches for sections emitted as diffs. */
  diffs?: Record<string, string>;
  /** Paths of dynamically discovered nested instruction files (AGENTS.md/CLAUDE.md) added in this update. */
  discoveredPaths?: string[];
  /** Present on fork/revert boundary snapshots so replays reconstruct exact state at that point. */
  boundary?: 'fork' | 'revert';
};

export type Update = {
  role: 'system-message';
  kind: typeof INSTRUCTIONS_UPDATE_KIND;
  content: string;
  metadata: InstructionUpdateMetadata;
  timestamp: number;
};

/** A prompt's sections, in order, each by its heading line (the part before the first heading as `opening`; a heading met
 * again gets its count). */
export function sectionsOf(prompt: string): Sections {
  const parts = prompt.split(/\n\n(?=## )/), seen = new Map<string, number>(), texts: Record<string, string> = {}, order: string[] = [];
  parts.forEach((part, index) => {
    const heading = index === 0 && !part.startsWith('## ') ? 'opening' : part.split('\n', 1)[0]!, count = (seen.get(heading) ?? 0) + 1;
    seen.set(heading, count);
    const key = count > 1 ? `${heading} (${count})` : heading;
    order.push(key);
    texts[key] = part;
  });
  return {order, texts};
}

const isUpdate = (message: unknown): message is Update =>
  (message as {role?: string; kind?: string} | null)?.role === 'system-message'
  && (message as {kind?: string}).kind === INSTRUCTIONS_UPDATE_KIND;

function compactUnifiedDiff(key: string, beforeText: string, afterText: string): string | undefined {
  const raw = createTwoFilesPatch(key, key, beforeText, afterText, '', '', {context: 2});
  const lines = raw.split('\n');
  // Strip the `Index:` and `===...` header lines if present, keeping `---`/`+++` and `@@` hunks.
  const start = lines.findIndex(line => line.startsWith('--- '));
  const body = (start >= 0 ? lines.slice(start) : lines).join('\n').trimEnd();
  if (!body || !body.includes('@@')) return undefined;
  return body;
}

/** The prompt in effect: `stored`, with the updates among `messages` applied in order.
 * Supports both full-section metadata and unified-diff patches. */
export function withUpdates(stored: string, messages: readonly unknown[]): string {
  const updates = messages.filter(isUpdate);
  if (!updates.length) return stored;
  const {order, texts} = sectionsOf(stored), current = {order, texts: {...texts}};
  for (const update of updates) {
    const meta = update.metadata;
    if (!meta) continue;
    if (Array.isArray(meta.order) && meta.order.length > 0) current.order = meta.order;
    if (meta.diffs) {
      for (const [key, patch] of Object.entries(meta.diffs)) {
        if (meta.texts && key in meta.texts) {
          current.texts[key] = meta.texts[key]!;
          continue;
        }
        const base = current.texts[key] ?? '';
        const patched = applyPatch(base, patch);
        if (typeof patched === 'string') current.texts[key] = patched;
      }
    }
    if (meta.texts) Object.assign(current.texts, meta.texts);
  }
  return current.order.map(key => current.texts[key] ?? '').filter(Boolean).join('\n\n');
}

/** Reconstruct effective instructions and known discovered instruction paths at a specific message boundary
 * (used on chat fork or turn revert so post-boundary deltas are cleanly excluded). */
export function instructionStateAtBoundary(
  stored: string,
  messages: readonly unknown[],
  boundaryExclusive = messages.length,
): {prompt: string; discoveredPaths: Set<string>} {
  const slice = messages.slice(0, Math.max(0, Math.min(messages.length, boundaryExclusive)));
  const discoveredPaths = new Set<string>();
  for (const row of slice) {
    if (!isUpdate(row)) continue;
    for (const p of row.metadata?.discoveredPaths ?? []) discoveredPaths.add(p);
  }
  return {prompt: withUpdates(stored, slice), discoveredPaths};
}

/** Known nested instruction file paths already injected into the conversation transcript. */
export function knownInstructionPaths(messages: readonly unknown[]): Set<string> {
  const paths = new Set<string>();
  for (const row of messages) {
    if (!isUpdate(row)) continue;
    for (const p of row.metadata?.discoveredPaths ?? []) paths.add(p);
  }
  return paths;
}

/** Build an instruction update carrying nested AGENTS.md/CLAUDE.md files discovered while reading files. */
export function discoveredInstructionsUpdate(
  effective: string,
  files: readonly {path: string; content: string}[],
): Update | undefined {
  const valid = files.filter(f => f.path && f.content.trim().length > 0);
  if (valid.length === 0) return undefined;
  const current = sectionsOf(effective);
  const nextOrder = [...current.order];
  const addedTexts: Record<string, string> = {};
  const addedSections: string[] = [];
  const discoveredPaths: string[] = [];

  for (const file of valid) {
    const key = `## Instructions (${file.path})`;
    const body = `${key}\n${file.content.trim()}`;
    if (current.texts[key] === body) continue;
    if (!nextOrder.includes(key)) nextOrder.push(key);
    addedTexts[key] = body;
    addedSections.push(body);
    discoveredPaths.push(file.path);
  }
  if (addedSections.length === 0) return undefined;
  return {
    role: 'system-message',
    kind: INSTRUCTIONS_UPDATE_KIND,
    timestamp: Date.now(),
    content: instructionsUpdateText(addedSections, []),
    metadata: {order: nextOrder, texts: addedTexts, discoveredPaths},
  };
}

/** The update from the prompt in effect to `next`, or undefined when no section differs.
 * Emits a unified diff for a modified section whenever the diff is strictly shorter than its full text. */
export function instructionsUpdate(
  effective: string,
  next: string,
  options: {boundary?: 'fork' | 'revert'} = {},
): Update | undefined {
  const before = sectionsOf(effective), after = sectionsOf(next);
  const changed = after.order.filter(key => before.texts[key] !== after.texts[key]);
  const removed = before.order.filter(key => !(key in after.texts));
  if (!changed.length && !removed.length && before.order.join('\n') === after.order.join('\n')) return undefined;

  const diffs: Record<string, string> = {};
  const renderedSections = changed.map(key => {
    const full = after.texts[key]!;
    const prev = before.texts[key];
    if (prev !== undefined) {
      const patch = compactUnifiedDiff(key, prev, full);
      if (patch) {
        const diffBlock = `${key} (unified diff)\n\`\`\`diff\n${patch}\n\`\`\``;
        if (diffBlock.length < full.length) {
          diffs[key] = patch;
          return diffBlock;
        }
      }
    }
    return full;
  });

  return {
    role: 'system-message',
    kind: INSTRUCTIONS_UPDATE_KIND,
    timestamp: Date.now(),
    content: instructionsUpdateText(renderedSections, removed.filter(key => key !== 'opening')),
    metadata: {
      order: after.order,
      texts: Object.fromEntries(changed.map(key => [key, after.texts[key]!])),
      ...Object.keys(diffs).length > 0 ? {diffs} : {},
      ...options.boundary ? {boundary: options.boundary} : {},
    },
  };
}
