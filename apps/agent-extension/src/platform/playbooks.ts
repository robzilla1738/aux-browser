// Shared frontend types and pure helpers for Compiled Playbooks / Fast Actions.
export type ParamValue = string | number | boolean;
export type PlaybookKind = 'browser' | 'mac' | 'workflow';
export type ParamKind = 'date' | 'filename' | 'path' | 'query' | 'url' | 'email' | 'text' | 'number' | 'boolean';

export interface PlaybookParam {
  name: string;
  label: string;
  type: 'string' | 'number' | 'boolean';
  kind?: ParamKind | undefined;
  defaultValue?: ParamValue | undefined;
  required?: boolean | undefined;
  locations?: ([number, string] | [number, string, string])[] | undefined;
}

export interface CompiledStep {
  domain: 'browser' | 'mac' | 'shell' | 'file';
  action?: string | undefined;
  op?: string | undefined;
  url?: string | undefined;
  bundleId?: string | undefined;
  app?: string | undefined;
  elementId?: string | undefined;
  name?: string | undefined;
  role?: string | undefined;
  target?: {role: string; name: string; within?: {role?: string; text?: string}} | undefined;
  text?: string | undefined;
  value?: ParamValue | undefined;
  command?: string | undefined;
  path?: string | undefined;
  optional?: boolean | undefined;
  intent: string;
}

export interface PlaybookRepairEntry {
  id: string;
  repairedAt: number;
  stepIndex: number;
  reason: string;
  summary: string;
  insertedCount: number;
  model?: {provider: string; modelId: string} | undefined;
}

export interface PlaybookRunStepSummary {
  index: number;
  domain: 'browser' | 'mac' | 'shell' | 'file';
  intent: string;
  status: 'ok' | 'healed' | 'skipped' | 'failed';
  durationMs: number;
  detail?: string | undefined;
  error?: string | undefined;
}

export interface PlaybookRunOutput {
  summary: string;
  url?: string | undefined;
  title?: string | undefined;
  text?: string | undefined;
}

export interface PlaybookLastRun {
  runId: string;
  at: number;
  status: 'ok' | 'healed' | 'failed';
  durationMs: number;
  llmCalls: number;
  repaired: boolean;
  error?: string | undefined;
  output?: PlaybookRunOutput | undefined;
  steps: PlaybookRunStepSummary[];
}

export interface PlaybookStats {
  runs: number;
  lastRunAt?: number | undefined;
  lastDurationMs?: number | undefined;
  lastLlmCalls?: number | undefined;
  lastStatus?: 'ok' | 'healed' | 'failed' | undefined;
  lastError?: string | undefined;
  lastRun?: PlaybookLastRun | undefined;
}

export interface CompiledPlaybook {
  id: string;
  slug: string;
  name: string;
  description?: string | undefined;
  kind: PlaybookKind;
  space: string;
  target: string;
  params: PlaybookParam[];
  steps: CompiledStep[];
  source?: {type: 'chat' | 'teach' | 'agent'; chatId?: string; compiledAt: number} | undefined;
  repairs?: PlaybookRepairEntry[] | undefined;
  stats?: PlaybookStats | undefined;
  createdAt?: number | undefined;
  updatedAt?: number | undefined;
}

export interface ChatCompilePreview {
  eligible: boolean;
  stepCount: number;
  domains: ('browser' | 'mac' | 'shell' | 'file')[];
  draft?: {
    name: string;
    description: string;
    kind: PlaybookKind;
    space: string;
    target: string;
    params: PlaybookParam[];
    steps: Pick<CompiledStep, 'domain' | 'intent'>[];
  } | undefined;
}

export interface PlaybookRunResult {
  ok: boolean;
  runId: string;
  playbookId: string;
  playbookName: string;
  status: 'ok' | 'healed' | 'failed';
  durationMs: number;
  llmCalls: number;
  repaired: boolean;
  repairEntry?: PlaybookRepairEntry | undefined;
  steps: PlaybookRunStepSummary[];
  output?: PlaybookRunOutput | undefined;
  error?: string | undefined;
}

export interface TeachStatus {
  active: boolean;
  sessionId?: string | undefined;
  startedAt?: number | undefined;
  space?: string | undefined;
  stepCount: number;
  steps: CompiledStep[];
}

export interface RoutinePlaybookLink {
  playbookId: string;
  playbookName?: string | undefined;
  params?: Record<string, ParamValue> | undefined;
  selfHeal?: boolean | undefined;
}

/** Parameters that must be prompted inline before executing (required with no default value). */
export function requiredMissingParams(playbook: Pick<CompiledPlaybook, 'params'>): PlaybookParam[] {
  return (playbook.params ?? []).filter(param => param.required === true && param.defaultValue === undefined);
}

/** Formats milliseconds into a compact human duration (e.g. `420ms`, `1.2s`). */
export function formatDurationMs(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return '';
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

/** Parses inline parameter input entered in Command Bar / Mini (`key=val` pairs or ordered values). */
export function parseInlineParamInput(raw: string, params: readonly PlaybookParam[]): Record<string, ParamValue> {
  const result: Record<string, ParamValue> = {};
  const trimmed = raw.trim();
  if (!trimmed) return result;
  if (params.length === 1 && !trimmed.includes('=')) {
    result[params[0]!.name] = coerceValue(trimmed, params[0]!.type);
    return result;
  }
  const tokens = trimmed.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
  let positional = 0;
  for (const token of tokens) {
    const eq = token.indexOf('=');
    if (eq > 0) {
      const key = token.slice(0, eq).trim();
      const val = stripQuotes(token.slice(eq + 1));
      const spec = params.find(p => p.name === key);
      result[key] = coerceValue(val, spec?.type ?? 'string');
    } else if (positional < params.length) {
      const spec = params[positional++]!;
      result[spec.name] = coerceValue(stripQuotes(token), spec.type);
    }
  }
  return result;
}

function stripQuotes(text: string): string {
  return text.length >= 2 && text.startsWith('"') && text.endsWith('"') ? text.slice(1, -1) : text;
}

function coerceValue(value: string, type: 'string' | 'number' | 'boolean'): ParamValue {
  if (type === 'number') {
    const num = Number(value);
    return Number.isFinite(num) ? num : value;
  }
  if (type === 'boolean') {
    if (value === 'true' || value === '1') return true;
    if (value === 'false' || value === '0') return false;
  }
  return value;
}
