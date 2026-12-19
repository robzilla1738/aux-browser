import {isDeepStrictEqual} from 'node:util';
import {widgetData, widgetModelResult, type Widget, type WidgetRun, type WidgetSource} from '../../../shared/widgets.ts';
import type {StateSeal} from '../data/state-seal.ts';
import {checkResponse, openCredential} from './credentials.ts';
import type {SavedWidget} from './store.ts';

export interface WidgetInputs {
  seal: StateSeal;
  resolve(value: string, interactive: boolean): Promise<string>;
  source(source: WidgetSource, secret: string | undefined, signal: AbortSignal): Promise<unknown>;
  summarize(accountId: number, input: {widgetId: string; prompt: string; data: unknown; model?: string; signal: AbortSignal}): Promise<{summary: string; tokens?: number}>;
}

export type Refresh = {interactive: boolean; push?: {data: unknown}; skipModel?: boolean};
export type Result = {data: unknown; summary?: string; modelData?: unknown; tokens?: number; changed: boolean; error?: string} | {error: string};

/** No database lock is held over 1Password, a network request or an inference. The caller
 * checks that this run still owns the cache before applying the answer. */
export async function runWidget(inputs: WidgetInputs, accountId: number, record: SavedWidget, request: Refresh, signal: AbortSignal): Promise<Result> {
  const {widget} = record;
  let secret: string | undefined;
  let fresh: {data: unknown; changed: boolean} | undefined;
  try {
    const saved = request.push ? undefined : openCredential(inputs.seal, accountId, record);
    if (saved) secret = await inputs.resolve(saved, request.interactive);
    signal.throwIfAborted();
    // Agent widgets keep the last published input across timer ticks and restarts.
    const input = request.push ? request.push.data : widget.source.kind === 'agent' ? widget.data ?? null
      : await inputs.source(widget.source, secret, signal);
    signal.throwIfAborted();
    const data = widgetData(widget.kind, input);
    checkResponse(data, secret);
    const changed = !isDeepStrictEqual(widget.data, data);
    const modelOnly = widget.source.kind === 'agent' && data === null;
    // A push may be the only copy of this data. Keep a validated result even when
    // the model is offline. A missing summary on the next run retries inference.
    fresh = {data, changed};
    if (request.skipModel) return fresh;
    const hasAnswer = !!widget.summary || widget.modelData !== undefined;
    if ((widget.instruction || widget.model) && (changed || !hasAnswer || modelOnly)) {
      // With no new source payload, a failed run must keep the last working frame.
      if (modelOnly && !changed && hasAnswer) fresh = undefined;
      const {summary, ...usage} = await inputs.summarize(accountId, {widgetId: widget.id, data, signal,
        prompt: widget.instruction || 'Summarize the current data for ' + widget.title + '.', ...widget.model ? {model: widget.model} : {}});
      checkResponse(summary, secret);
      const result = widgetModelResult(widget.kind, summary);
      if (result.modelData !== undefined) checkResponse(result.modelData, secret);
      return {data, ...result, ...usage,
        changed: changed || widget.summary !== result.summary || !isDeepStrictEqual(widget.modelData, result.modelData)};
    }
    return {data, changed, modelData: widget.modelData, ...widget.summary ? {summary: widget.summary} : {}};
  } catch (error) {
    signal.throwIfAborted();
    // The source/model adapters supply user-facing errors. Never echo a credential, even if
    // a transport includes its entire request in a diagnostic.
    const message = error instanceof Error && error.message ? error.message : 'The widget couldn’t refresh.';
    return {...fresh, error: secret && message.includes(secret) ? 'The service rejected this connection.' : message};
  }
}

export function recordResult(widget: Widget, result: Result, now: number): WidgetRun {
  const run: WidgetRun = {at: now};
  if (result.error) run.error = widget.error = result.error;
  else delete widget.error;
  if ('data' in result) {
    widget.refreshedAt = now;
    widget.data = result.data;
    if (result.modelData === undefined) delete widget.modelData;
    else widget.modelData = result.modelData;
    if (result.summary === undefined) delete widget.summary;
    else widget.summary = result.summary;
    run.changed = result.changed;
    if (result.tokens !== undefined) run.tokens = result.tokens;
  }
  // Diagnostics are a rolling log on the hot path of every surface, separate from the
  // complete version archive. Keep it bounded even for continuously updating widgets.
  widget.runs = [run, ...widget.runs ?? []].slice(0, 100);
  return run;
}
