import {z} from 'zod';

// ObserverApp, StatusMenu and the native command runner all write lines to the same pipe.
// Older helpers and historical events may populate fields absent on current macOS builds.
const text = z.string(), number = z.number(), integer = z.int(), count = integer.nonnegative();
const flag = z.boolean().optional(), label = text.optional();
const mouse = z.enum(['mouse.click', 'mouse.context_menu']);
const button = z.enum(['left', 'right', 'middle', 'other']).optional();
const modifiers = z.array(z.enum(['command', 'control', 'option', 'shift', 'function', 'alt', 'meta']));
const shortcut = {keyEquivalent: text, modifiers};
const click = {button, clickCount: integer.optional()};
const target = z.object({
  targetId: label, role: label, subrole: label, title: label,
  description: label, value: label, placeholder: label, identifier: label,
});
const ax = z.object({mode: z.enum(['fullTree', 'diffFromPrevious']), text}).optional();
const reason = {reason: label};
const event = (kind, payload, context) => z.object({
  occurredAt: number, source: z.enum(['mac_ax', 'win_uia']), appName: text, bundleId: text, windowTitle: text,
  url: label, domain: label, target: target.optional(),
  kind: typeof kind === 'string' ? z.literal(kind) : kind,
  payload: z.object(payload), ...context,
});
const events = z.discriminatedUnion('kind', [
  event(z.enum(['session.started', 'session.ended']), reason),
  event('window.changed', reason, {ax}),
  event(mouse, click, {ax}),
  event('mouse.drag', {button, origin: target.optional(), destination: target.optional()}, {ax}),
  event('keyboard.shortcut', shortcut),
  event('keyboard.text_input', {text, submitted: flag, value: label, typedCharacters: count.optional()}),
  event('keyboard.submit', {modifiers: modifiers.optional()}, {ax}),
  event('selection.changed', {
    selectedText: label,
    selectedRange: z.object({location: integer, length: integer}).optional(),
    selectedItems: z.array(target).optional(),
  }),
  event('screen.ocr', {text, captureMs: number.nonnegative()}),
]);

// Browser signals deliberately omit window contents and capture targets.
const signal = (kind, details) => z.object({
  occurredAt: number, bundleId: text, kind: typeof kind === 'string' ? z.literal(kind) : kind, ...details,
});
const signals = z.discriminatedUnion('kind', [
  signal(mouse, {button, clickCount: integer.positive().optional()}),
  signal('mouse.drag', {button}),
  signal('keyboard.text_started'),
  signal('keyboard.text_input', {characterCount: count, text: label}),
  signal('keyboard.submit', {modifiers: modifiers.optional()}),
  signal('keyboard.shortcut', shortcut),
]);

const health = {
  platform: z.enum(['darwin', 'win32']).optional(), protocolVersion: integer.optional(),
  nativeCaptureAvailable: flag, inputCaptureAvailable: flag, screenOcrAvailable: flag,
  screenOcrLanguages: z.array(text).optional(), trayAvailable: flag, packageIdentityAvailable: flag,
  recorderProgressAt: number.optional(), state: z.enum(['starting', 'running', 'paused', 'stopped']).optional(),
  accessibilityTrusted: flag, inputMonitoringTrusted: flag, eventTapHealthy: flag, inputTapRunning: flag,
  observerRegistrationFailures: count.optional(), secureInput: flag, screenRecordingTrusted: flag,
  permissionSheetVisible: flag, systemSessionActive: flag, idle: flag, pid: integer.optional(),
  observerPid: integer.optional(), responsibleSelf: flag, message: label,
  capture: z.object({
    bundleId: text, captures: count, emptyCaptures: count, lastTreeBytes: count, maxTreeBytes: count,
    lastValueChars: count.optional(), lastWalk: z.record(text, z.union([number, text, z.boolean()])).optional(),
  }).optional(),
};
const menu = {
  action: z.enum(['pause', 'resume', 'clear', 'clear-app-session', 'include-application', 'exclude-application',
    'include-domain', 'exclude-domain', 'show-settings', 'shutdown', 'messages-permissions']),
  completed: flag,
  duration: z.enum(['thirty_minutes', 'one_hour', 'until_tomorrow']).optional(),
  scope: z.enum(['last_ten_minutes', 'last_hour', 'last_day', 'all']).optional(),
  bundleId: label, domain: label,
};
const line = (type, fields) => z.object({type: z.literal(type), ...fields});
const helper = z.discriminatedUnion('type', [
  line('event', {event: events}),
  line('health', health),
  line('suppression', {bucketStartedAt: number, counts: z.record(text, count)}),
  line('menu-action', menu),
  line('result', {
    id: label, ok: z.boolean(), data: z.unknown().optional(),
    error: z.object({code: text, message: text, ...reason}).optional(),
  }),
  line('protocol-error', {message: text}),
  line('browser-signal', {signal: signals}),
  line('attention', {occurredAt: number, frontmostBundleId: text, inputAgeSeconds: number.nonnegative()}),
  line('status-menu', {items: text}),
]);

export default z.toJSONSchema(helper);
