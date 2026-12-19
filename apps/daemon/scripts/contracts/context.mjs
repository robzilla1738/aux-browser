import {z} from 'zod';

const string = z.string(), label = string.optional(), text = string.min(1);
const num = z.number(), time = num.nonnegative(), count = z.int().nonnegative(), positive = z.int().positive();
const flag = z.boolean().optional();
const target = z.object({
  targetId: label, role: label, subrole: label, title: label, description: label, value: label, placeholder: label, identifier: label,
});
const axMode = z.enum(['fullTree', 'diffFromPrevious']).optional();
const capture = {axMode, overlay: flag};
const button = z.enum(['left', 'right', 'middle', 'other']).optional();
const modifiers = z.array(z.enum(['command', 'control', 'option', 'shift', 'function', 'alt', 'meta']));
const trigger = z.enum(['navigation', 'discovery', 'sweep', 'activation', 'interaction']);
const shape = z.enum(['aria', 'text']);
const session = {reason: label};
const keyboard = {characterCount: count, submitted: flag, draft: flag, coalesced: positive.optional()};
const payloads = {
  'content.snapshot': {
    trigger, shape: shape.optional(), deduped: z.boolean(), media: flag, rawBytes: count, redactedBytes: count,
    captureMs: time, storeMs: time, ...capture,
  },
  'session.started': session,
  'session.ended': session,
  'window.changed': {...session, previousTitle: label, ...capture},
  'mouse.click': {button, clickCount: positive.optional(), ...capture},
  'mouse.context_menu': {button, ...capture},
  'mouse.drag': {button, origin: target.optional(), destination: target.optional(), ...capture},
  'keyboard.shortcut': {modifiers, key: string},
  'keyboard.text_input': keyboard,
  'keyboard.submit': {key: z.enum(['enter', 'return']), modifiers: modifiers.optional(), ...capture},
  'selection.changed': {
    characterCount: count.optional(), itemCount: count.optional(),
    selectedRange: z.object({location: z.int(), length: count}).optional(), coalesced: positive.optional(),
  },
  'screen.ocr': {trigger: z.literal('ax-blind'), characterCount: count, captureMs: time},
};
const payload = z.discriminatedUnion('kind', Object.entries(payloads).map(([kind, fields]) =>
  z.object({kind: z.literal(kind), ...fields})));
const kinds = Object.keys(payloads);
const base = {
  occurredAt: num, appName: string, bundleId: string, windowTitle: string.default(''),
  url: label, target: target.default({}),
};
const source = z.literal('aux_dom');
const content = string.optional();
const date = z.union([num, z.unknown()]).optional();
const clear = (kind, fields) => z.object({kind: z.literal(kind), ...fields});
export default {
  clearContextAwarenessTargetSchema: z.discriminatedUnion('kind', [
    clear('all'), clear('today'), clear('timeRange', {from: num, to: num}), clear('application', {bundleId: text}),
    clear('domain', {domain: text}), clear('session', {sessionId: text}),
  ]),
  contextAwarenessEventInputSchema: z.union([
    z.object({
      ...base, source, kind: z.literal('content.snapshot'), trigger, shape: shape.default('aria'), content: string, media: flag,
      captureMs: time.default(0), redactions: z.object({inspected: num, byRule: z.record(string, num)}).optional(),
    }),
    z.object({
      ...base, source, kind: z.enum(['mouse.click', 'mouse.context_menu', 'mouse.drag',
        'keyboard.text_input', 'keyboard.submit', 'keyboard.shortcut']), payload, content,
    }),
    z.object({...base, source: z.enum(['mac_ax', 'win_uia']), kind: z.enum(kinds.slice(1)), payload, content}),
  ]),
  contextAwarenessEventPayloadSchema: payload,
  contextAwarenessEventQuerySchema: z.object({
    from: num.optional(), to: num.optional(), source: z.enum(['aux_dom', 'mac_ax', 'win_uia']).optional(),
    kind: z.enum(kinds).optional(), bundleId: label, domain: label, limit: z.int().min(1).max(500).default(100),
  }),
  contextAwarenessEventTargetSchema: target,
  contextAwarenessReadQuerySchema: z.object({
    ids: z.array(z.unknown()).min(1).max(20), offset: count.optional(), match: text.max(200).optional(),
    contextLines: count.max(100).optional(),
  }),
  contextAwarenessSearchQuerySchema: z.object({
    queries: z.array(text).max(3).optional(), from: date, to: date, app: text.optional(), domain: z.unknown().optional(),
    limit: z.int().min(1).max(100).default(20), offset: count.default(0),
  }),
  contextAwarenessSummaryKindSchema: z.enum(['10min', '6h']),
};
