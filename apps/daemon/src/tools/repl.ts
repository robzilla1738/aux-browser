import {Type} from 'typebox';
import type {ReplSession} from '../repl/session.ts';
import {RESULT_BUDGET_BYTES, type Tool, type ToolResult} from './common.ts';
import {MAX_TIMEOUT_MS, MIN_TIMEOUT_MS} from './shell.ts';

/** A session the tool runs in: the REPL session, or a chat's (repl/chat-host.ts), which also takes the call's id for Ask first. */
type Runner = {run(code: string, options?: {signal?: AbortSignal; toolCallId?: string; timeoutMs?: number; roomBytes?: number}): ReturnType<ReplSession['run']>};
/** `budgetBytes`: the turn's result budget for the chat's model (tools/common.ts `resultBudgetFor`), which the step's reports fit. */
export function createReplTool(session: () => Promise<Runner>, description = '', {budgetBytes = () => RESULT_BUDGET_BYTES}: {budgetBytes?: () => number} = {}): Tool<{title: string; code: string; timeout_ms?: number}> {
  return {
    name: 'repl',
    label: 'Browser',
    description,
    // A step's limit is its own `timeout_ms` when given, with bash's floor and ceiling (a day); else the sandbox's 120 s.
    parameters: Type.Object({title: Type.String(), code: Type.String(), timeout_ms: Type.Optional(Type.Number({minimum: MIN_TIMEOUT_MS, maximum: MAX_TIMEOUT_MS}))}),
    async execute(toolCallId, {code, timeout_ms: given}, signal) {
      const timeoutMs = given === undefined || !Number.isFinite(given) ? undefined : Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(given)));
      const result = await (await session()).run(code, {toolCallId, roomBytes: budgetBytes(), ...timeoutMs === undefined ? {} : {timeoutMs}, ...signal ? {signal} : {}});
      return {content: result.content, details: result.details as unknown as Record<string, unknown>, ...result.isError ? {isError: true} : {}} as ToolResult;
    },
  };
}
