// The `smartPaste` namespace: Semantic Twin to Smart Copy (`⌘⇧V`).
// Observes the focused web form natively via `AuxActor.observeTarget` (zero DevTools attach),
// reads ANY clipboard source (text, HTML/Markdown/CSV table, PDF via `aux-pdf.node`, image screenshot)
// plus optional Space Memory context, maps values via deterministic parser + model fallback,
// and returns field fills to apply. NEVER auto-submits.
import {z} from 'zod';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {directLauncher} from '../direct-launcher.ts';
import {normalizeClipboard, readMacPasteboard, type ClipboardInput} from '../smart-paste/clipboard.ts';
import {extractFormFromApc, type ObservedForm, type SmartPasteField} from '../smart-paste/form-observe.ts';
import {buildSmartPastePlan, type ModelFieldExtractor} from '../smart-paste/mapper.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';

export const NEEDS_BINDINGS = true;

const controlTypeSchema = z.enum([
  'text', 'email', 'tel', 'url', 'number', 'date', 'datetime-local', 'month', 'time',
  'textarea', 'select', 'checkbox', 'radio', 'contenteditable', 'search',
]);

const fallbackFieldSchema = z.object({
  fieldId: z.string().min(1).max(128),
  domNodeId: z.number().int().optional(),
  controlType: controlTypeSchema,
  name: z.string().max(256),
  label: z.string().max(512),
  placeholder: z.string().max(512),
  autofillHints: z.array(z.string().max(128)).max(16).optional(),
  options: z.array(z.object({
    value: z.string().max(512),
    text: z.string().max(512),
    disabled: z.boolean().optional(),
  })).max(300).optional(),
  currentValue: z.string().max(4096).optional(),
  checked: z.boolean().optional(),
  focused: z.boolean().optional(),
  required: z.boolean().optional(),
  isSensitive: z.boolean().optional(),
  bounds: z.object({x: z.number(), y: z.number(), width: z.number(), height: z.number()}).optional(),
  index: z.number().int().min(0),
});

const planInputSchema = z.object({
  targetId: z.string().min(1).max(256).optional(),
  spaceId: z.string().min(1).max(128).optional(),
  useSpaceMemory: z.boolean().optional(),
  clipboard: z.object({
    text: z.string().max(200_000).optional(),
    html: z.string().max(400_000).optional(),
    imageDataUrl: z.string().max(18_000_000).optional(),
    pdfFilePaths: z.array(z.string().max(4096)).max(5).optional(),
    pdfBase64: z.string().max(18_000_000).optional(),
  }).optional(),
  fallbackFields: z.array(fallbackFieldSchema).max(200).optional(),
  pageUrl: z.string().max(4096).optional(),
  pageTitle: z.string().max(1024).optional(),
});

function parseModelJson(raw: string): Array<{fieldId: string; value: string | boolean; confidence?: number}> {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return [];
  const parsed = JSON.parse(cleaned.slice(start, end + 1)) as {fields?: unknown};
  if (!Array.isArray(parsed.fields)) return [];
  const results: Array<{fieldId: string; value: string | boolean; confidence?: number}> = [];
  for (const item of parsed.fields) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as {fieldId?: unknown; value?: unknown; confidence?: unknown};
    if (typeof entry.fieldId !== 'string' || !entry.fieldId) continue;
    if (typeof entry.value !== 'string' && typeof entry.value !== 'boolean') continue;
    results.push({
      fieldId: entry.fieldId,
      value: entry.value,
      ...(typeof entry.confidence === 'number' ? {confidence: entry.confidence} : {}),
    });
  }
  return results;
}

function buildExtractorPrompt(form: ObservedForm, clipboardText: string, spaceMemoryContext?: string): string {
  const fieldsSummary = form.fields
    .filter(field => !field.isSensitive)
    .map(field => ({
      fieldId: field.fieldId,
      type: field.controlType,
      label: field.label || undefined,
      name: field.name || undefined,
      placeholder: field.placeholder || undefined,
      ...(field.options?.length ? {options: field.options.slice(0, 60).map(opt => ({value: opt.value, text: opt.text}))} : {}),
    }));
  const parts = [
    'Map values from the clipboard content into the matching web form fields.',
    'Return ONLY JSON matching {"fields":[{"fieldId":"...","value":"..."|true|false,"confidence":0.0-1.0}]}.',
    'Rules: only include fields with clear evidence; for date fields use YYYY-MM-DD; for select fields use one of the listed option values; never invent missing values; never submit the form.',
    `Form fields:\n${JSON.stringify(fieldsSummary)}`,
  ];
  if (clipboardText) parts.push(`Clipboard text:\n${clipboardText.slice(0, 12_000)}`);
  if (spaceMemoryContext) parts.push(`Optional Space profile context (use only if clipboard omits a field):\n${spaceMemoryContext.slice(0, 2000)}`);
  return parts.join('\n\n');
}

export async function create(core: Core, daemon: Daemon, bindings: Bindings): Promise<ProcedureRecord> {
  const [{modelManagers, quickModel}, {memoryCuration}] = await Promise.all([
    import('./models.ts'),
    import('../memory/curation.ts'),
  ]);
  const [managers, curation] = await Promise.all([
    modelManagers(daemon, bindings),
    memoryCuration(daemon, bindings),
  ]);

  const makeModelExtractor = (accountId: number): ModelFieldExtractor => async ({form, clipboard, spaceMemoryContext}) => {
    const manager = managers(accountId);
    const wantsVision = Boolean(clipboard.imageDataUrl);
    const selection = (wantsVision
      ? await manager.resolveByCategory('vision').catch(() => undefined)
      : undefined)
      ?? await manager.resolveByCategory('fast').catch(() => undefined)
      ?? await quickModel(daemon, bindings, accountId, {override: false});
    if (!selection) return [];
    const resolved = await manager.resolve(selection.modelId, selection.provider).catch(() => undefined);
    if (!resolved) return [];

    const promptText = buildExtractorPrompt(form, clipboard.text, spaceMemoryContext);
    const content: Array<{type: 'text'; text: string} | {type: 'image'; data: string; mimeType: string}> = [
      {type: 'text', text: promptText},
    ];
    if (clipboard.imageDataUrl) {
      const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/.exec(clipboard.imageDataUrl);
      if (match) content.push({type: 'image', mimeType: match[1]!, data: match[2]!});
    }

    const stream = await manager.streamSimple(
      resolved.model,
      {
        systemPrompt: 'You extract structured form-fill mappings as strict JSON. Never output prose.',
        messages: [{role: 'user', content, timestamp: Date.now()}],
      },
      {...(resolved.apiKey ? {apiKey: resolved.apiKey} : {})},
    );
    let output = '';
    for await (const event of stream as unknown as AsyncIterable<{type?: string; delta?: string; message?: {content?: Array<{type?: string; text?: string}>}}>) {
      if (event?.type === 'text_delta' && typeof event.delta === 'string') output += event.delta;
      else if (event?.type === 'done' && !output && Array.isArray(event.message?.content)) {
        output = event.message.content.filter(p => p.type === 'text' && typeof p.text === 'string').map(p => p.text!).join('');
      }
    }
    return parseModelJson(output);
  };

  return {
    plan: core.accountProcedure.input(planInputSchema).mutation(async ({ctx, input}) => {
      let form: ObservedForm | null = null;
      let usedNativeObserve = false;

      // 1. Prefer native `AuxActor.observeTarget` (zero DevTools attach, preserves BFCache & password managers).
      if (input.targetId && daemon.bridge.browserCdp) {
        try {
          const {observeTargetNative} = await import('../browser/aux-actor-observe.ts');
          const observed = await observeTargetNative(await daemon.bridge.browserCdp(), input.targetId, {partition: JSON.stringify(['paste', ctx.accountId, input.spaceId])});
          if (observed) {
            form = extractFormFromApc(observed.apc, {
              ...(observed.observation.url !== undefined ? {url: observed.observation.url} : {}),
              ...(observed.observation.title !== undefined ? {title: observed.observation.title} : {}),
            });
            usedNativeObserve = true;
          }
        } catch {
          // Fall back cleanly when native observeTarget is unavailable on an older browser or test fixture.
        }
      }

      if (!form && input.fallbackFields?.length) {
        const fields: SmartPasteField[] = input.fallbackFields.map(field => ({
          fieldId: field.fieldId,
          ...(field.domNodeId !== undefined ? {domNodeId: field.domNodeId} : {}),
          controlType: field.controlType,
          name: field.name,
          label: field.label,
          placeholder: field.placeholder,
          autofillHints: field.autofillHints ?? [],
          ...(field.options !== undefined ? {
            options: field.options.map(opt => ({
              value: opt.value,
              text: opt.text,
              ...(opt.disabled !== undefined ? {disabled: opt.disabled} : {}),
            })),
          } : {}),
          ...(field.currentValue !== undefined ? {currentValue: field.currentValue} : {}),
          ...(field.checked !== undefined ? {checked: field.checked} : {}),
          ...(field.focused !== undefined ? {focused: field.focused} : {}),
          ...(field.required !== undefined ? {required: field.required} : {}),
          ...(field.isSensitive !== undefined ? {isSensitive: field.isSensitive} : {}),
          ...(field.bounds !== undefined ? {bounds: field.bounds} : {}),
          index: field.index,
        }));
        const focused = fields.find(field => field.focused);
        form = {
          ...(input.pageUrl ? {url: input.pageUrl} : {}),
          ...(input.pageTitle ? {title: input.pageTitle} : {}),
          ...(focused ? {focusedFieldId: focused.fieldId} : {}),
          fields,
        };
      }

      if (!form || !form.fields.length) {
        return {sourceKind: 'empty' as const, usedModel: false, usedNativeObserve, autoSubmit: false as const, fills: []};
      }

      // 2. Normalize clipboard (native snapshot from Chromium, else local macOS NSPasteboard fallback + aux-pdf.node).
      const rawClipboard: ClipboardInput = input.clipboard
        ? input.clipboard
        : await readMacPasteboard(daemon.launcher ?? directLauncher);
      const clipboard = await normalizeClipboard(rawClipboard);

      // 3. Optional Space Memory profile context (opt-in, never overwrites clipboard values).
      let spaceMemoryContext: string | undefined;
      if (input.useSpaceMemory) {
        try {
          const scope = await curation.scopeFor(ctx.accountId, {toolState: {memory: {space: input.spaceId}}});
          if (!('closed' in scope && scope.closed)) {
            const root = daemon.data.paths.accountTaskRoot(ctx.accountId);
            const hits = await curation.search(ctx.accountId, root, scope, {
              queries: ['contact profile name email phone company address'],
              maxResults: 3,
              range: undefined,
              excludeContextAwareness: true,
            }) as Array<{excerpt?: string}>;
            const text = hits.map(hit => hit.excerpt).filter(Boolean).join('\n');
            if (text) spaceMemoryContext = text;
          }
        } catch {
          spaceMemoryContext = undefined;
        }
      }

      const plan = await buildSmartPastePlan({
        form,
        clipboard,
        spaceMemoryContext,
        modelExtractor: makeModelExtractor(ctx.accountId),
      });

      return {
        ...plan,
        usedNativeObserve,
      };
    }),
  };
}
