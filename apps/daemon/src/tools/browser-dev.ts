// Typed direct Browser-as-IDE tools (`browser_console`, `browser_network`, `browser_screenshot_diff`):
// let models inspect CDP console/exceptions, inspect/mock/throttle/emulate network traffic, and
// capture/compare visual screenshot diffs directly without writing ad-hoc REPL JavaScript.
import {Type} from 'typebox';
import type {CdpConsoleEntry} from '../browse/console.ts';
import type {BrowserEmulationOptions, NetworkEntry, NetworkMockRule, NetworkThrottleOptions} from '../browse/network.ts';
import type {ChatRepl} from '../repl/chat-host.ts';
import {text, type Tool, type ToolResult} from './common.ts';

function formatConsoleLine(entry: CdpConsoleEntry): string {
  const loc = entry.url ? ` (${entry.url}${entry.line !== undefined ? `:${entry.line}${entry.column !== undefined ? `:${entry.column}` : ''}` : ''})` : '';
  const frameTag = entry.frame ? ` [frame:${entry.frame}]` : '';
  const head = `#${entry.id} [${entry.type}/${entry.source}]${frameTag} ${entry.text}${loc}`;
  return entry.stack ? `${head}\n${entry.stack}` : head;
}

function formatNetworkLine(entry: NetworkEntry): string {
  const status = entry.failed ? `FAILED (${entry.failed})` : String(entry.status || 'pending');
  return `[${entry.requestId}] ${entry.method} ${status} ${entry.type} ${entry.ms}ms ${entry.size}B ${entry.url}`;
}

export interface BrowserDevToolsOptions {
  /** Resolves a `browser_*` surface handle (like "s1") in this chat to its Chromium targetId. */
  resolveHandle?: ((handle: string) => string | undefined) | undefined;
}

const SURFACE_HANDLE = /^s\d+$/i;

function resolveTarget(
  input: {handle?: string; target_id?: string},
  resolveHandle?: (handle: string) => string | undefined,
): {targetId?: string; fromHandle?: boolean; error?: string} {
  const rawHandle = input.handle?.trim();
  const rawTarget = input.target_id?.trim();
  if (rawHandle) {
    const mapped = resolveHandle?.(rawHandle);
    if (mapped) return {targetId: mapped, fromHandle: true};
    if (SURFACE_HANDLE.test(rawHandle)) {
      return {error: `No open browser surface "${rawHandle}" in this chat. Open one with browser_open or pass a target_id.`};
    }
    return {targetId: rawHandle};
  }
  if (rawTarget) {
    const mapped = SURFACE_HANDLE.test(rawTarget) ? resolveHandle?.(rawTarget) : undefined;
    if (mapped) return {targetId: mapped, fromHandle: true};
    return {targetId: rawTarget};
  }
  return {};
}

async function attachResolvedHandle(repl: ChatRepl, targetId: string): Promise<void> {
  if (typeof repl.run !== 'function') return;
  await repl.run(`await attachBrowserTab(${JSON.stringify(targetId)});`).catch(() => undefined);
}

export function createBrowserDevTools(openRepl: () => Promise<ChatRepl>, options: BrowserDevToolsOptions = {}): Tool<any>[] {
  const {resolveHandle} = options;
  const browserConsole: Tool<{
    action?: 'read' | 'start' | 'clear';
    handle?: string;
    target_id?: string;
    levels?: Array<'log' | 'info' | 'warn' | 'error' | 'debug' | 'exception'>;
    since?: number;
    limit?: number;
    errors_only?: boolean;
  }> = {
    name: 'browser_console',
    label: 'Browser console',
    description: 'Read, start, or clear real CDP browser console output (console API calls, uncaught exceptions, unhandled promise rejections, browser Log entries, stack traces, and iframe/worker logs) on the active or named browser tab (by browser_* handle or target_id).',
    parameters: Type.Object({
      action: Type.Optional(Type.Union([Type.Literal('read'), Type.Literal('start'), Type.Literal('clear')], {
        description: 'read (default): enables CDP capture if needed and returns entries; start: enables capture; clear: clears buffered entries.',
      })),
      handle: Type.Optional(Type.String({description: 'Optional browser_* surface handle (like "s1").'})),
      target_id: Type.Optional(Type.String({description: 'Optional browser tab targetId (defaults to the active page).'})),
      levels: Type.Optional(Type.Array(Type.Union([
        Type.Literal('log'),
        Type.Literal('info'),
        Type.Literal('warn'),
        Type.Literal('error'),
        Type.Literal('debug'),
        Type.Literal('exception'),
      ]), {description: 'Optional level filter.'})),
      since: Type.Optional(Type.Integer({minimum: 0, description: 'Only return entries with id strictly greater than `since`.'})),
      limit: Type.Optional(Type.Integer({minimum: 1, maximum: 1000, description: 'Max entries to return (default 100).'})),
      errors_only: Type.Optional(Type.Boolean({description: 'Return only error and exception entries.'})),
    }),
    async execute(_toolCallId, input): Promise<ToolResult> {
      const resolved = resolveTarget(input, resolveHandle);
      if (resolved.error) return text(resolved.error, {available: false, handle: input.handle});
      const repl = await openRepl();
      if (!repl.getConsole) throw new Error('Browser console capture is not available in this session.');
      const action = input.action ?? 'read';
      const query = () => repl.getConsole!({
        ...(resolved.targetId ? {targetId: resolved.targetId} : {}),
        ...(input.levels ? {levels: input.levels} : {}),
        ...(input.since !== undefined ? {since: input.since} : {}),
        limit: input.limit ?? 100,
        ...(input.errors_only !== undefined ? {errorsOnly: input.errors_only} : {}),
        start: action !== 'clear',
        clear: action === 'clear',
      });
      let summary = await query();
      if (!summary.available && resolved.fromHandle && resolved.targetId) {
        await attachResolvedHandle(repl, resolved.targetId);
        summary = await query();
      }
      if (!summary.available) {
        return text('No browser tab is attached yet. Open or attach a tab first.', summary as unknown as Record<string, unknown>);
      }
      if (action === 'clear') {
        return text(`Cleared browser console buffer for ${summary.url || summary.targetId}.`, summary as unknown as Record<string, unknown>);
      }
      if (action === 'start') {
        return text(`CDP browser console capture active on ${summary.url || summary.targetId} (${summary.entries.length} buffered entries, ${summary.errorCount} errors, ${summary.warningCount} warnings).`, summary as unknown as Record<string, unknown>);
      }
      const header = `Console on ${summary.url || summary.targetId} (${summary.entries.length} shown, ${summary.errorCount} errors, ${summary.warningCount} warnings):`;
      const body = summary.entries.length
        ? summary.entries.map(formatConsoleLine).join('\n')
        : '(no console entries matching filter)';
      return text(`${header}\n${body}`, summary as unknown as Record<string, unknown>);
    },
  };

  const browserNetwork: Tool<{
    action?: 'entries' | 'start' | 'stop' | 'response_body' | 'websockets' | 'sse' | 'mock' | 'unmock' | 'mocks' | 'throttle' | 'emulate';
    handle?: string;
    target_id?: string;
    request_id?: string;
    failed_only?: boolean;
    filter?: string;
    limit?: number;
    har_path?: string;
    mock?: NetworkMockRule;
    mock_id?: string;
    throttle?: NetworkThrottleOptions;
    emulate?: BrowserEmulationOptions;
  }> = {
    name: 'browser_network',
    label: 'Browser network',
    description: 'Inspect and control browser network traffic via CDP: list HTTP requests, fetch response bodies, inspect WebSocket frames and SSE events, mock/intercept requests (`Fetch.enable`), throttle network/CPU, and emulate devices, media, or color scheme (accepts a browser_* handle or target_id).',
    parameters: Type.Object({
      action: Type.Optional(Type.Union([
        Type.Literal('entries'),
        Type.Literal('start'),
        Type.Literal('stop'),
        Type.Literal('response_body'),
        Type.Literal('websockets'),
        Type.Literal('sse'),
        Type.Literal('mock'),
        Type.Literal('unmock'),
        Type.Literal('mocks'),
        Type.Literal('throttle'),
        Type.Literal('emulate'),
      ], {description: 'Action to perform (default "entries").'})),
      handle: Type.Optional(Type.String({description: 'Optional browser_* surface handle (like "s1").'})),
      target_id: Type.Optional(Type.String({description: 'Optional browser tab targetId (defaults to the active page).'})),
      request_id: Type.Optional(Type.String({description: 'For response_body: requestId from entries.'})),
      failed_only: Type.Optional(Type.Boolean({description: 'For entries: return only failed requests and HTTP >= 400.'})),
      filter: Type.Optional(Type.String({description: 'For entries: substring match on URL, method, or resource type.'})),
      limit: Type.Optional(Type.Integer({minimum: 1, maximum: 1000, description: 'Max entries to return (default 100).'})),
      har_path: Type.Optional(Type.String({description: 'For stop: optional file path to save a HAR 1.2 recording.'})),
      mock: Type.Optional(Type.Object({
        id: Type.Optional(Type.String()),
        urlPattern: Type.String({minLength: 1}),
        method: Type.Optional(Type.String()),
        resourceType: Type.Optional(Type.String()),
        status: Type.Optional(Type.Integer({minimum: 100, maximum: 599})),
        headers: Type.Optional(Type.Record(Type.String(), Type.String())),
        body: Type.Optional(Type.String()),
        contentType: Type.Optional(Type.String()),
        fail: Type.Optional(Type.String()),
        delayMs: Type.Optional(Type.Integer({minimum: 0, maximum: 60_000})),
        times: Type.Optional(Type.Integer({minimum: 1})),
      }, {description: 'For mock: request interception rule.'})),
      mock_id: Type.Optional(Type.String({description: 'For unmock: specific mock id to remove (omit to clear all mocks).'})),
      throttle: Type.Optional(Type.Object({
        preset: Type.Optional(Type.Union([Type.Literal('offline'), Type.Literal('slow-3g'), Type.Literal('fast-3g'), Type.Literal('4g'), Type.Literal('none')])),
        offline: Type.Optional(Type.Boolean()),
        latencyMs: Type.Optional(Type.Number({minimum: 0})),
        downloadThroughput: Type.Optional(Type.Number()),
        uploadThroughput: Type.Optional(Type.Number()),
        cpuRate: Type.Optional(Type.Number({minimum: 1, maximum: 20})),
      }, {description: 'For throttle: network/CPU throttling preset or explicit values.'})),
      emulate: Type.Optional(Type.Object({
        device: Type.Optional(Type.Union([Type.Literal('iphone-15'), Type.Literal('pixel-8'), Type.Literal('ipad'), Type.Literal('desktop'), Type.Literal('reset')])),
        width: Type.Optional(Type.Integer({minimum: 100, maximum: 8000})),
        height: Type.Optional(Type.Integer({minimum: 100, maximum: 8000})),
        deviceScaleFactor: Type.Optional(Type.Number({minimum: 0.5, maximum: 5})),
        mobile: Type.Optional(Type.Boolean()),
        userAgent: Type.Optional(Type.String()),
        colorScheme: Type.Optional(Type.Union([Type.Literal('light'), Type.Literal('dark'), Type.Literal('no-preference')])),
        reducedMotion: Type.Optional(Type.Union([Type.Literal('reduce'), Type.Literal('no-preference')])),
        media: Type.Optional(Type.Union([Type.Literal('screen'), Type.Literal('print'), Type.Literal('')])),
      }, {description: 'For emulate: viewport/device, userAgent, media, or prefers-color-scheme override.'})),
    }),
    async execute(_toolCallId, input): Promise<ToolResult> {
      const resolved = resolveTarget(input, resolveHandle);
      if (resolved.error) return text(resolved.error, {available: false, handle: input.handle});
      const repl = await openRepl();
      const action = input.action ?? 'entries';
      if (action === 'entries') {
        if (!repl.getNetwork) throw new Error('Browser network inspection is not available in this session.');
        const readEntries = () => repl.getNetwork!({
          ...(resolved.targetId ? {targetId: resolved.targetId} : {}),
          ...(input.failed_only !== undefined ? {failedOnly: input.failed_only} : {}),
          ...(input.filter ? {filter: input.filter} : {}),
          limit: input.limit ?? 100,
          ensureStart: true,
        });
        let snap = await readEntries();
        if (!snap.available && resolved.fromHandle && resolved.targetId) {
          await attachResolvedHandle(repl, resolved.targetId);
          snap = await readEntries();
        }
        if (!snap.available) {
          return text('No browser tab is attached yet. Open or attach a tab first.', snap as unknown as Record<string, unknown>);
        }
        const header = `Network on ${snap.url || snap.targetId} (${snap.entries.length} shown, ${snap.failedCount} failed, capturing=${snap.capturing}):`;
        const body = snap.entries.length ? snap.entries.map(formatNetworkLine).join('\n') : '(no requests recorded yet)';
        return text(`${header}\n${body}`, snap as unknown as Record<string, unknown>);
      }
      if (!repl.networkAction) throw new Error('Browser network controls are not available in this session.');
      const runAction = () => repl.networkAction!({
        action,
        ...(resolved.targetId ? {targetId: resolved.targetId} : {}),
        ...(input.request_id ? {requestId: input.request_id} : {}),
        ...(input.har_path ? {harPath: input.har_path} : {}),
        ...(input.mock ? {mock: input.mock} : {}),
        ...(input.mock_id ? {mockId: input.mock_id} : {}),
        ...(input.throttle ? {throttle: input.throttle} : {}),
        ...(input.emulate ? {emulate: input.emulate} : {}),
      });
      let res: unknown;
      try {
        res = await runAction();
      } catch (error) {
        if (!resolved.fromHandle || !resolved.targetId || !/(?:No page is attached|not attached)/i.test(String((error as Error)?.message ?? ''))) throw error;
        await attachResolvedHandle(repl, resolved.targetId);
        res = await runAction();
      }
      return text(JSON.stringify(res, null, 2), (res && typeof res === 'object' ? res : {result: res}) as Record<string, unknown>);
    },
  };

  const browserScreenshotDiff: Tool<{
    action?: 'compare' | 'baseline';
    handle?: string;
    target_id?: string;
    name?: string;
    baseline?: string;
    path?: string;
    threshold?: number;
    full_page?: boolean;
    include_image?: boolean;
  }> = {
    name: 'browser_screenshot_diff',
    label: 'Browser screenshot diff',
    description: 'Capture a visual screenshot baseline or diff the current browser tab pixel-by-pixel against a saved baseline (named in-session baseline, PNG file path, or base64 PNG), returning changed pixel counts/ratio and the highlighted diff PNG (accepts a browser_* handle or target_id).',
    parameters: Type.Object({
      action: Type.Optional(Type.Union([Type.Literal('compare'), Type.Literal('baseline')], {
        description: 'baseline: capture and save a baseline screenshot under `name` (default "default") and optional `path`; compare (default): diff current tab against `baseline` or named `name`.',
      })),
      handle: Type.Optional(Type.String({description: 'Optional browser_* surface handle (like "s1").'})),
      target_id: Type.Optional(Type.String({description: 'Optional browser tab targetId (defaults to the active page).'})),
      name: Type.Optional(Type.String({description: 'In-session baseline key (default "default").'})),
      baseline: Type.Optional(Type.String({description: 'Baseline PNG file path or base64 data.'})),
      path: Type.Optional(Type.String({description: 'Optional file path to save the baseline or diff PNG.'})),
      threshold: Type.Optional(Type.Number({minimum: 0, maximum: 1, description: 'Per-channel pixel diff threshold (0..1, default 0.1).'})),
      full_page: Type.Optional(Type.Boolean({description: 'Capture full scrollable page instead of viewport.'})),
      include_image: Type.Optional(Type.Boolean({description: 'Include the visual diff PNG inline in the tool result (default true).'})),
    }),
    async execute(_toolCallId, input): Promise<ToolResult> {
      const resolved = resolveTarget(input, resolveHandle);
      if (resolved.error) return text(resolved.error, {available: false, handle: input.handle});
      const repl = await openRepl();
      if (!repl.diffScreenshot) throw new Error('Browser screenshot diff is not available in this session.');
      const runDiff = () => repl.diffScreenshot!({
        action: input.action ?? 'compare',
        ...(resolved.targetId ? {targetId: resolved.targetId} : {}),
        ...(input.name ? {name: input.name} : {}),
        ...(input.baseline ? {baseline: input.baseline} : {}),
        ...(input.path ? {path: input.path} : {}),
        ...(input.threshold !== undefined ? {threshold: input.threshold} : {}),
        ...(input.full_page !== undefined ? {fullPage: input.full_page} : {}),
      });
      let res;
      try {
        res = await runDiff();
      } catch (error) {
        if (!resolved.fromHandle || !resolved.targetId || !/(?:No page is attached|not attached)/i.test(String((error as Error)?.message ?? ''))) throw error;
        await attachResolvedHandle(repl, resolved.targetId);
        res = await runDiff();
      }
      if (res.action === 'baseline') {
        const msg = `Captured screenshot baseline "${res.name}" (${res.bytes} bytes${res.path ? `, saved to ${res.path}` : ''}).`;
        return text(msg, res as unknown as Record<string, unknown>);
      }
      const pct = ((res.changedRatio ?? 0) * 100).toFixed(2);
      const summary = res.matches
        ? `Screenshot matches baseline (${res.width}x${res.height}, 0 changed pixels).`
        : `Screenshot differs from baseline: ${res.changedPixels} changed pixels (${pct}% of ${res.width}x${res.height})${res.path ? `, saved diff to ${res.path}` : ''}.`;
      const {imageBase64, ...details} = res;
      if (imageBase64 && input.include_image !== false) {
        return {
          content: [
            {type: 'text', text: summary},
            {type: 'image', data: imageBase64, mimeType: 'image/png'},
          ],
          details: details as Record<string, unknown>,
        };
      }
      return text(summary, details as Record<string, unknown>);
    },
  };

  return [browserConsole, browserNetwork, browserScreenshotDiff];
}
