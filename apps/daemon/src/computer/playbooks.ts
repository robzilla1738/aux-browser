import {randomUUID} from 'node:crypto';
import path from 'node:path';
import type {Daemon} from '../daemon.ts';
import {FileJsonStoreBackend} from '../data/json-file.ts';
import {playbookTemplate} from '../../../../vendor/aux-daemon/computer/playbooks.mjs';

export type LegacyScope = {kind: 'mac' | 'browser'; space: string; target: string};
export type PlaybookKind = 'browser' | 'mac' | 'workflow';
export type ParamKind = 'date' | 'filename' | 'path' | 'query' | 'url' | 'email' | 'text' | 'number' | 'boolean';
export type ParamValue = string | number | boolean;
export type ParamLocation = [number, string] | [number, string, string];

export interface PlaybookParam {
  name: string;
  label: string;
  type: 'string' | 'number' | 'boolean';
  kind?: ParamKind | undefined;
  defaultValue?: ParamValue | undefined;
  required?: boolean | undefined;
  locations?: ParamLocation[] | undefined;
}

export interface BrowserTarget {
  role: string;
  name: string;
  within?: {role?: string | undefined; text?: string | undefined} | undefined;
  text?: string | undefined;
  placeholder?: string | undefined;
  exact?: boolean | undefined;
}

export interface StepExpect {
  textIncludes?: string | undefined;
  textGone?: string | undefined;
  urlIncludes?: string | undefined;
  titleIncludes?: string | undefined;
  value?: string | number | boolean | undefined;
  windowTitle?: string | undefined;
  ms?: number | undefined;
}

export interface BrowserStep {
  domain: 'browser';
  action: 'open' | 'navigate' | 'click' | 'type' | 'select' | 'press' | 'hover' | 'scroll' | 'wait';
  url?: string | undefined;
  target?: BrowserTarget | undefined;
  text?: string | undefined;
  value?: string | undefined;
  key?: string | undefined;
  direction?: 'up' | 'down' | 'left' | 'right' | undefined;
  amount?: number | undefined;
  ms?: number | undefined;
  optional?: boolean | undefined;
  intent: string;
  expect?: StepExpect | undefined;
  retryMs?: number | undefined;
}

export interface MacStep {
  domain: 'mac';
  action: 'open' | 'press' | 'setValue' | 'replaceText' | 'select' | 'menu' | 'keys' | 'wait' | 'focus' | 'click' | 'window';
  bundleId: string;
  app?: string | undefined;
  windowTitle?: string | undefined;
  elementId?: string | undefined;
  name?: string | undefined;
  role?: string | undefined;
  within?: string | undefined;
  nth?: number | undefined;
  identifier?: string | undefined;
  menu?: string | string[] | undefined;
  value?: ParamValue | undefined;
  text?: string | undefined;
  keys?: string[] | undefined;
  windowOp?: string | undefined;
  optional?: boolean | undefined;
  intent: string;
  expect?: StepExpect | undefined;
  retryMs?: number | undefined;
}

export interface ShellStep {
  domain: 'shell';
  command: string;
  cwd?: string | undefined;
  timeoutMs?: number | undefined;
  expectExitCode?: number | undefined;
  optional?: boolean | undefined;
  intent: string;
}

export interface FileStep {
  domain: 'file';
  op: 'write' | 'append' | 'copy' | 'move' | 'mkdir';
  path: string;
  destination?: string | undefined;
  content?: string | undefined;
  optional?: boolean | undefined;
  intent: string;
}

export type CompiledStep = BrowserStep | MacStep | ShellStep | FileStep;

export interface PlaybookRepairEntry {
  id: string;
  repairedAt: number;
  stepIndex: number;
  reason: string;
  summary: string;
  insertedCount: number;
  model?: {provider: string; modelId: string} | undefined;
  previousSteps: CompiledStep[];
  previousParams: PlaybookParam[];
}

export interface PlaybookRunStepSummary {
  index: number;
  domain: CompiledStep['domain'];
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

export interface PlaybookSource {
  type: 'chat' | 'teach' | 'agent';
  chatId?: string | undefined;
  compiledAt: number;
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
  /** Backward-compatible positional view kept in sync with `params` for agent `replaySteps`. */
  inputs: {name: string; type: 'string' | 'number' | 'boolean'; locations: ParamLocation[]}[];
  steps: CompiledStep[];
  /** Raw legacy steps preserved when created through `remember` so agent `expandPlaybook` keeps exact shapes. */
  legacySteps?: Record<string, unknown>[] | undefined;
  source?: PlaybookSource | undefined;
  repairs?: PlaybookRepairEntry[] | undefined;
  stats?: PlaybookStats | undefined;
  createdAt: number;
  updatedAt: number;
}

export interface PlaybookSaveInput {
  id?: string | undefined;
  name: string;
  description?: string | undefined;
  kind?: PlaybookKind | undefined;
  space?: string | undefined;
  target?: string | undefined;
  params?: PlaybookParam[] | undefined;
  steps: CompiledStep[];
  source?: PlaybookSource | undefined;
}

export interface PublicPlaybookRepairEntry {
  id: string;
  repairedAt: number;
  stepIndex: number;
  reason: string;
  summary: string;
  insertedCount: number;
  model?: {provider: string; modelId: string} | undefined;
}

export type PublicPlaybook = Omit<CompiledPlaybook, 'repairs' | 'legacySteps'> & {
  repairs?: PublicPlaybookRepairEntry[] | undefined;
};

/** Clean URL- and CLI-friendly slug from a playbook name. */
export function slugifyPlaybookName(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return slug || 'fast-action';
}

export function inferPlaybookKind(steps: readonly CompiledStep[]): PlaybookKind {
  const domains = new Set(steps.map(step => step.domain));
  if (domains.size === 1) {
    if (domains.has('browser')) return 'browser';
    if (domains.has('mac')) return 'mac';
  }
  return 'workflow';
}

export function summarizePlaybookTarget(steps: readonly CompiledStep[], fallback = 'Local workflow'): string {
  const targets: string[] = [];
  const push = (value: string | undefined) => {
    const clean = value?.trim();
    if (clean && !targets.includes(clean)) targets.push(clean);
  };
  for (const step of steps) {
    if (step.domain === 'browser' && step.url) {
      try { push(new URL(step.url).origin); } catch { push(step.url); }
    } else if (step.domain === 'mac') {
      push(step.bundleId || step.app);
    } else if (step.domain === 'shell') {
      push('Shell');
    } else if (step.domain === 'file') {
      push('Files');
    }
  }
  return targets.length ? targets.slice(0, 2).join(' + ') : fallback;
}

function legacyStepToCompiled(kind: 'browser' | 'mac', target: string, raw: Record<string, unknown>, index: number): CompiledStep {
  if (raw.domain === 'browser' || raw.domain === 'mac' || raw.domain === 'shell' || raw.domain === 'file') {
    return raw as unknown as CompiledStep;
  }
  if (kind === 'browser') {
    const type = String(raw.type ?? 'click');
    const action = (['open', 'navigate', 'click', 'type', 'select', 'press', 'hover', 'scroll', 'wait'].includes(type) ? type : 'click') as BrowserStep['action'];
    const rawTarget = raw.target as BrowserTarget | undefined;
    const label = rawTarget?.name || rawTarget?.role || `step ${index + 1}`;
    return {
      domain: 'browser',
      action,
      ...(typeof raw.url === 'string' ? {url: raw.url} : target.startsWith('http') ? {url: target} : {}),
      ...(rawTarget ? {target: rawTarget} : {}),
      ...(typeof raw.text === 'string' ? {text: raw.text} : {}),
      ...(typeof raw.value === 'string' ? {value: raw.value} : {}),
      ...(typeof raw.ms === 'number' ? {ms: raw.ms} : {}),
      ...(raw.expect && typeof raw.expect === 'object' ? {expect: raw.expect as StepExpect} : {}),
      intent: `${action[0]!.toUpperCase()}${action.slice(1)} ${label}`,
    };
  }
  const hasMenu = typeof raw.menu === 'string' || Array.isArray(raw.menu);
  const rawAction = String(raw.action ?? (hasMenu ? 'menu' : 'press'));
  const action = (['open', 'press', 'setValue', 'replaceText', 'select', 'menu', 'keys', 'wait', 'focus', 'click', 'window'].includes(rawAction) ? rawAction : 'press') as MacStep['action'];
  const label = typeof raw.name === 'string' ? raw.name : Array.isArray(raw.menu) ? raw.menu.join(' › ') : typeof raw.menu === 'string' ? raw.menu : `step ${index + 1}`;
  return {
    domain: 'mac',
    action,
    bundleId: typeof raw.bundleId === 'string' ? raw.bundleId : target,
    ...(typeof raw.elementId === 'string' ? {elementId: raw.elementId} : {}),
    ...(typeof raw.name === 'string' ? {name: raw.name} : {}),
    ...(typeof raw.role === 'string' ? {role: raw.role} : {}),
    ...(typeof raw.within === 'string' ? {within: raw.within} : {}),
    ...(typeof raw.nth === 'number' ? {nth: raw.nth} : {}),
    ...(hasMenu ? {menu: raw.menu as string | string[]} : {}),
    ...(typeof raw.value === 'string' || typeof raw.value === 'number' || typeof raw.value === 'boolean' ? {value: raw.value} : {}),
    ...(raw.expect && typeof raw.expect === 'object' ? {expect: raw.expect as StepExpect} : {}),
    intent: `${hasMenu ? 'Menu' : action} ${label}`,
  };
}

function legacyInputsOf(params: readonly PlaybookParam[]): CompiledPlaybook['inputs'] {
  return params
    .filter(param => Array.isArray(param.locations) && param.locations.length > 0)
    .map(param => ({name: param.name, type: param.type, locations: param.locations!}));
}

/** Upgrades a legacy `computer-playbooks.json` entry into a normalized `CompiledPlaybook` without data loss. */
export function normalizePlaybookEntry(raw: Record<string, unknown>): CompiledPlaybook {
  const now = Date.now();
  const id = typeof raw.id === 'string' && raw.id ? raw.id : randomUUID();
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : 'Untitled fast action';
  const slug = typeof raw.slug === 'string' && raw.slug.trim() ? raw.slug.trim() : slugifyPlaybookName(name);
  const rawKind = raw.kind === 'browser' || raw.kind === 'mac' || raw.kind === 'workflow' ? raw.kind : 'workflow';
  const space = typeof raw.space === 'string' && raw.space ? raw.space : 'home';
  const rawSteps = Array.isArray(raw.steps) ? raw.steps as Record<string, unknown>[] : [];
  const isLegacy = rawSteps.length > 0 && !('domain' in rawSteps[0]!);
  const target = typeof raw.target === 'string' && raw.target ? raw.target : '';
  const steps: CompiledStep[] = isLegacy
    ? rawSteps.map((step, index) => legacyStepToCompiled(rawKind === 'mac' ? 'mac' : 'browser', target, step, index))
    : rawSteps as unknown as CompiledStep[];
  const rawParams = Array.isArray(raw.params) ? raw.params as PlaybookParam[] : undefined;
  const rawInputs = Array.isArray(raw.inputs) ? raw.inputs as {name: string; type: 'string' | 'number' | 'boolean'; locations: ParamLocation[]}[] : [];
  const params: PlaybookParam[] = rawParams ?? rawInputs.map(input => ({
    name: slugifyPlaybookName(input.name).replace(/-/g, '_'),
    label: input.name,
    type: input.type,
    required: true,
    locations: input.locations,
  }));
  return {
    id,
    slug,
    name,
    ...(typeof raw.description === 'string' && raw.description ? {description: raw.description} : {}),
    kind: rawKind,
    space,
    target: target || summarizePlaybookTarget(steps),
    params,
    inputs: rawInputs.length ? rawInputs : legacyInputsOf(params),
    steps,
    ...(isLegacy ? {legacySteps: rawSteps} : Array.isArray(raw.legacySteps) ? {legacySteps: raw.legacySteps as Record<string, unknown>[]} : {}),
    ...(raw.source && typeof raw.source === 'object' ? {source: raw.source as PlaybookSource} : {}),
    ...(Array.isArray(raw.repairs) && raw.repairs.length ? {repairs: raw.repairs as PlaybookRepairEntry[]} : {}),
    ...(raw.stats && typeof raw.stats === 'object' ? {stats: raw.stats as PlaybookStats} : {}),
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : now,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : now,
  };
}

/** Strips heavy rollback step snapshots from list/get responses over IPC & Remote Control. */
export function toPublicPlaybook(entry: CompiledPlaybook): PublicPlaybook {
  const {legacySteps: _legacy, repairs, ...rest} = entry;
  return {
    ...rest,
    ...(repairs?.length ? {
      repairs: repairs.map(({id, repairedAt, stepIndex, reason, summary, insertedCount, model}) => ({
        id,
        repairedAt,
        stepIndex,
        reason,
        summary,
        insertedCount,
        ...(model ? {model} : {}),
      })),
    } : {}),
  };
}

function uniqueSlug(entries: readonly CompiledPlaybook[], base: string, excludeId?: string): string {
  const taken = new Set(entries.filter(entry => entry.id !== excludeId).map(entry => entry.slug));
  if (!taken.has(base)) return base;
  for (let suffix = 2; ; suffix++) {
    const candidate = `${base}-${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

export interface PlaybooksStoreBackend {
  readAsync(): Promise<{entries: Record<string, unknown>[]}>;
  withLockAsync<T>(work: (current: {entries: Record<string, unknown>[]}) => {result: T; next: {entries: Record<string, unknown>[]}}): Promise<T>;
}

/** Playbooks store backed by a JSON file (or an in-memory backend in tests). */
export function createPlaybooksStore(backend: PlaybooksStoreBackend) {
  const readAll = async (): Promise<CompiledPlaybook[]> => {
    const {entries} = await backend.readAsync();
    return (entries ?? []).map(entry => normalizePlaybookEntry(entry));
  };

  return {
    /** Lists playbooks. When given a legacy Computer Use `scope`, returns legacy-shaped entries compatible with `expandPlaybook`. */
    async list(scope?: LegacyScope | {space?: string}): Promise<CompiledPlaybook[]> {
      const entries = await readAll();
      if (!scope) return entries;
      if ('kind' in scope && 'target' in scope) {
        return entries
          .filter(entry => entry.kind === scope.kind && entry.target === scope.target && entry.space === scope.space)
          .map(entry => (entry.legacySteps ? {...entry, steps: entry.legacySteps as unknown as CompiledStep[]} : entry));
      }
      return scope.space ? entries.filter(entry => entry.space === scope.space) : entries;
    },

    async get(idOrSlugOrName: string): Promise<CompiledPlaybook | undefined> {
      const needle = idOrSlugOrName.trim();
      if (!needle) return undefined;
      const lower = needle.toLowerCase();
      const entries = await readAll();
      return entries.find(entry => entry.id === needle)
        ?? entries.find(entry => entry.slug.toLowerCase() === lower)
        ?? entries.find(entry => entry.name.toLowerCase() === lower);
    },

    /** Legacy Computer Use agent remember hook (`browser_act` / `mac_act` `remember` parameter). */
    async remember(scope: LegacyScope, name: string, steps: unknown[]) {
      const title = name.trim(), template = playbookTemplate(scope.kind, steps);
      if (!title || !template) return undefined;
      return backend.withLockAsync(({entries: rawEntries}) => {
        const entries = (rawEntries ?? []).map(entry => normalizePlaybookEntry(entry));
        const existing = entries.findIndex(entry => entry.kind === scope.kind && entry.target === scope.target && entry.space === scope.space && entry.name === title);
        const now = Date.now();
        const prior = existing >= 0 ? entries[existing] : undefined;
        const id = prior?.id ?? randomUUID();
        const rawSteps = template.steps as Record<string, unknown>[];
        const compiledSteps = rawSteps.map((step, index) => legacyStepToCompiled(scope.kind, scope.target, step, index));
        const params: PlaybookParam[] = template.inputs.map((input: {name: string; type: 'string' | 'number' | 'boolean'; locations: ParamLocation[]}) => ({
          name: slugifyPlaybookName(input.name).replace(/-/g, '_'),
          label: input.name,
          type: input.type,
          required: true,
          locations: input.locations,
        }));
        const entry: CompiledPlaybook = {
          id,
          slug: prior?.slug ?? uniqueSlug(entries, slugifyPlaybookName(title), id),
          name: title,
          kind: scope.kind,
          space: scope.space,
          target: scope.target,
          params,
          inputs: template.inputs,
          steps: compiledSteps,
          legacySteps: rawSteps,
          source: prior?.source ?? {type: 'agent', compiledAt: now},
          ...(prior?.repairs ? {repairs: prior.repairs} : {}),
          ...(prior?.stats ? {stats: prior.stats} : {}),
          createdAt: prior?.createdAt ?? now,
          updatedAt: now,
        };
        if (existing < 0) entries.push(entry);
        else entries[existing] = entry;
        return {result: entry, next: {entries: entries as unknown as Record<string, unknown>[]}};
      });
    },

    /** Creates or updates a full compiled playbook. */
    async save(input: PlaybookSaveInput): Promise<CompiledPlaybook> {
      const title = input.name.trim();
      if (!title) throw new Error('Playbook name is required.');
      if (!input.steps.length) throw new Error('Playbook requires at least one step.');
      return backend.withLockAsync(({entries: rawEntries}) => {
        const entries = (rawEntries ?? []).map(entry => normalizePlaybookEntry(entry));
        const now = Date.now();
        const space = input.space?.trim() || 'home';
        const existingIndex = input.id
          ? entries.findIndex(entry => entry.id === input.id)
          : entries.findIndex(entry => entry.space === space && entry.name.toLowerCase() === title.toLowerCase());
        const prior = existingIndex >= 0 ? entries[existingIndex] : undefined;
        const id = prior?.id ?? input.id ?? randomUUID();
        const params = (input.params ?? []).map(param => ({
          ...param,
          name: param.name.trim().replace(/[^a-zA-Z0-9_]/g, '_') || 'input',
          label: param.label.trim() || param.name,
        }));
        const kind = input.kind ?? inferPlaybookKind(input.steps);
        const target = input.target?.trim() || summarizePlaybookTarget(input.steps);
        const entry: CompiledPlaybook = {
          id,
          slug: uniqueSlug(entries, slugifyPlaybookName(title), id),
          name: title,
          ...(input.description?.trim() ? {description: input.description.trim()} : {}),
          kind,
          space,
          target,
          params,
          inputs: legacyInputsOf(params),
          steps: structuredClone(input.steps),
          ...(input.source ? {source: input.source} : prior?.source ? {source: prior.source} : {}),
          ...(prior?.repairs?.length ? {repairs: prior.repairs} : {}),
          ...(prior?.stats ? {stats: prior.stats} : {}),
          createdAt: prior?.createdAt ?? now,
          updatedAt: now,
        };
        if (existingIndex < 0) entries.push(entry);
        else entries[existingIndex] = entry;
        return {result: entry, next: {entries: entries as unknown as Record<string, unknown>[]}};
      });
    },

    /** Persists a single-step self-healing patch with a versioned rollback snapshot. */
    async applyRepair(
      id: string,
      patch: {
        stepIndex: number;
        reason: string;
        summary: string;
        nextSteps: CompiledStep[];
        nextParams?: PlaybookParam[] | undefined;
        insertedCount: number;
        model?: {provider: string; modelId: string} | undefined;
        repairedAt?: number | undefined;
      },
    ): Promise<{playbook: CompiledPlaybook; repair: PlaybookRepairEntry}> {
      return backend.withLockAsync(({entries: rawEntries}) => {
        const entries = (rawEntries ?? []).map(entry => normalizePlaybookEntry(entry));
        const index = entries.findIndex(entry => entry.id === id);
        if (index < 0) throw new Error('Playbook not found.');
        const current = entries[index]!;
        const now = patch.repairedAt ?? Date.now();
        const repair: PlaybookRepairEntry = {
          id: randomUUID(),
          repairedAt: now,
          stepIndex: patch.stepIndex,
          reason: patch.reason,
          summary: patch.summary,
          insertedCount: patch.insertedCount,
          ...(patch.model ? {model: patch.model} : {}),
          previousSteps: structuredClone(current.steps),
          previousParams: structuredClone(current.params),
        };
        const nextParams = patch.nextParams ? structuredClone(patch.nextParams) : current.params;
        const updated: CompiledPlaybook = {
          ...current,
          steps: structuredClone(patch.nextSteps),
          params: nextParams,
          inputs: legacyInputsOf(nextParams),
          legacySteps: undefined,
          repairs: [...(current.repairs ?? []), repair],
          updatedAt: now,
        };
        entries[index] = updated;
        return {result: {playbook: updated, repair}, next: {entries: entries as unknown as Record<string, unknown>[]}};
      });
    },

    /** 1-click rollback to the snapshot before a repair (defaults to the latest repair). */
    async revertRepair(id: string, repairId?: string): Promise<{ok: boolean; playbook: CompiledPlaybook}> {
      return backend.withLockAsync(({entries: rawEntries}) => {
        const entries = (rawEntries ?? []).map(entry => normalizePlaybookEntry(entry));
        const index = entries.findIndex(entry => entry.id === id);
        if (index < 0) throw new Error('Playbook not found.');
        const current = entries[index]!;
        const repairs = current.repairs ?? [];
        if (!repairs.length) throw new Error('This playbook has no repair to revert.');
        const targetIndex = repairId ? repairs.findIndex(entry => entry.id === repairId) : repairs.length - 1;
        if (targetIndex < 0) throw new Error('Repair snapshot not found.');
        const target = repairs[targetIndex]!;
        const remaining = repairs.slice(0, targetIndex);
        const restoredParams = structuredClone(target.previousParams);
        const restored: CompiledPlaybook = {
          ...current,
          steps: structuredClone(target.previousSteps),
          params: restoredParams,
          inputs: legacyInputsOf(restoredParams),
          ...(remaining.length ? {repairs: remaining} : {repairs: undefined}),
          updatedAt: Date.now(),
        };
        entries[index] = restored;
        return {result: {ok: true, playbook: restored}, next: {entries: entries as unknown as Record<string, unknown>[]}};
      });
    },

    async recordRun(
      id: string,
      outcome: {
        durationMs: number;
        llmCalls: number;
        status: 'ok' | 'healed' | 'failed';
        error?: string | undefined;
        at?: number | undefined;
        lastRun?: PlaybookLastRun | undefined;
      },
    ): Promise<CompiledPlaybook | undefined> {
      return backend.withLockAsync(({entries: rawEntries}) => {
        const entries = (rawEntries ?? []).map(entry => normalizePlaybookEntry(entry));
        const index = entries.findIndex(entry => entry.id === id);
        if (index < 0) return {result: undefined, next: {entries: entries as unknown as Record<string, unknown>[]}};
        const current = entries[index]!;
        const updated: CompiledPlaybook = {
          ...current,
          stats: {
            runs: (current.stats?.runs ?? 0) + 1,
            lastRunAt: outcome.at ?? Date.now(),
            lastDurationMs: outcome.durationMs,
            lastLlmCalls: outcome.llmCalls,
            lastStatus: outcome.status,
            ...(outcome.error ? {lastError: outcome.error} : {}),
            ...(outcome.lastRun ? {lastRun: outcome.lastRun} : {}),
          },
        };
        entries[index] = updated;
        return {result: updated, next: {entries: entries as unknown as Record<string, unknown>[]}};
      });
    },

    forget(id: string) {
      return backend.withLockAsync(({entries: rawEntries}) => {
        const entries = rawEntries ?? [];
        return {
          result: {ok: entries.some(entry => entry.id === id)},
          next: {entries: entries.filter(entry => entry.id !== id)},
        };
      });
    },
  };
}

export function computerPlaybooks(daemon: Daemon, accountId: number) {
  const backend = new FileJsonStoreBackend<{entries: Record<string, unknown>[]}>(
    path.join(daemon.data.paths.accountRoot(accountId), 'computer-playbooks.json'),
    {entries: []},
    {
      write: work => daemon.boundary.sync(work),
      writeAsync: work => daemon.boundary.awaited(work),
      noteUntracked: () => daemon.boundary.noteUntracked(),
    },
  );
  return createPlaybooksStore(backend);
}
