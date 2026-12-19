import {useEffect, useState} from 'react';
import {t} from '../../strings/t.ts';
import {plainText} from '../plain-text.ts';
import {toolTitle} from './words.ts';

/** A tool call as the daemon stores it in an assistant message. */
export type ToolCallPart = {type: 'toolCall'; id: string; name: string; arguments?: Record<string, unknown>};

const isCall = (value: unknown): value is ToolCallPart => typeof value === 'object' && value !== null && typeof (value as ToolCallPart).name === 'string' && typeof (value as ToolCallPart).id === 'string';

/** A call's title as a step shows it while it runs: its action word and its detail. */
export const callTitle = (call: ToolCallPart): string => Object.values(toolTitle({kind: 'tool', id: call.id, name: call.name, arguments: call.arguments ?? {}, state: 'running', result: undefined, interactions: []})).filter(Boolean).join(' ');

export function activityLine({isRunning, calls, hasFailed, lastText}: {isRunning: boolean; calls: readonly unknown[]; hasFailed: boolean; lastText?: string | undefined}): string {
  if (isRunning) {
    const latest = calls.findLast(isCall);
    return latest ? callTitle(latest) : t('Thinking');
  }
  if (hasFailed) return t('Failed');
  return plainText(lastText ?? '');
}

export const POLL_MS = 900;

/** A running chat's last tool calls, read again every 900 ms while the page is visible; none once it stops. */
export function useLiveToolCalls(read: () => Promise<unknown>, isRunning: boolean): unknown[] {
  const [calls, setCalls] = useState<unknown[]>([]);
  useEffect(() => {
    if (!isRunning) return setCalls([]);
    let isCurrent = true;
    const tick = () => {
      if (document.visibilityState !== 'visible') return;
      void read().then(found => (isCurrent ? setCalls(Array.isArray(found) ? found : []) : undefined), () => {});
    };
    tick();
    const timer = setInterval(tick, POLL_MS);
    return () => ((isCurrent = false), clearInterval(timer));
  }, [isRunning]);
  return calls;
}
