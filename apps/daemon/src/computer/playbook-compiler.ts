// Compiles a completed Aux chat transcript (or recorded Teach steps) into a clean, parameterized,
// deterministic CompiledPlaybook. Pure functions so it is fast and directly unit-testable.
import {
  inferPlaybookKind,
  slugifyPlaybookName,
  summarizePlaybookTarget,
  type BrowserStep,
  type BrowserTarget,
  type CompiledStep,
  type FileStep,
  type MacStep,
  type ParamKind,
  type ParamLocation,
  type ParamValue,
  type PlaybookKind,
  type PlaybookParam,
  type ShellStep,
  type StepExpect,
} from './playbooks.ts';

export interface TranscriptMessage {
  role?: string;
  content?: unknown;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  details?: Record<string, unknown>;
}

export interface ChatDraft {
  name: string;
  description: string;
  kind: PlaybookKind;
  space: string;
  target: string;
  params: PlaybookParam[];
  steps: CompiledStep[];
}

export interface ChatCompilePreview {
  eligible: boolean;
  stepCount: number;
  domains: ('browser' | 'mac' | 'shell' | 'file')[];
  draft?: ChatDraft | undefined;
}

interface ToolCallEntry {
  id: string;
  name: string;
  args: Record<string, unknown>;
  result?: TranscriptMessage | undefined;
}

interface RefDescriptor {
  role?: string | undefined;
  name?: string | undefined;
  elementId?: string | undefined;
  within?: string | undefined;
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?)?$|^\d{1,2}\/\d{1,2}\/\d{2,4}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const URL_PATTERN = /^https?:\/\/[^\s]+$/i;
const PATH_PATTERN = /^(?:\/|~\/|\.\/)[^\s]+\.[a-zA-Z0-9]{1,8}$|^(?:\/|~\/)[^\s/]+(?:\/[^\s/]+)+$/;
const FILENAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,120}\.(?:csv|tsv|json|md|txt|pdf|png|jpe?g|webp|xlsx?|docx?|pptx?|zip|tar|gz|html?|xml|yaml|yml|log|sql)$/i;
const SEARCH_LABEL = /\b(search|query|find|filter|lookup|keyword|term)\b/i;

function textOfContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part): part is {type?: string; text?: string} => Boolean(part && typeof part === 'object'))
    .filter(part => part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text!)
    .join('\n');
}

/** Parses rendered browser/Mac observation lines to recover semantic `{role, name, elementId}` for a `ref` like `e12` or `d1:461`. */
function parseRefsFromText(text: string): Map<string, RefDescriptor> {
  const refs = new Map<string, RefDescriptor>();
  if (!text) return refs;
  const unescapeQuoted = (raw: string) => raw.replace(/\\(["\\])/g, '$1');
  for (const line of text.split('\n')) {
    // Matches AuxActor APC lines: `button "Free" [d1:461]`, `link "Support" → /help [d1:227]`, `+ spinbutton "Page" = "1" [d1:289]`.
    const actorLine = /^\s*(?:[+-]\s+)?([a-zA-Z][a-zA-Z0-9_-]*)\s+"((?:\\.|[^"\\])+)"[^\n]*\[([a-zA-Z0-9_-]+:\d+)\]/.exec(line);
    if (actorLine) {
      refs.set(actorLine[3]!, {role: actorLine[1], name: unescapeQuoted(actorLine[2]!)});
      continue;
    }
    // Matches forms like: `[e12] button "Export CSV"`, `[r3] textbox "Date"`, `- button "Submit" [ref=e4]`, `e7 (u42) textField "Search"`.
    const bracketed = /\[?\b(e\d+|r\d+|m\d+|t\d+)\b\]?(?:\s*\((u\d+)\))?(?:\s+\[([^\]]+)\])?\s+([A-Za-z][A-Za-z0-9_-]*)\s+"([^"]+)"/.exec(line);
    if (bracketed) {
      refs.set(bracketed[1]!, {elementId: bracketed[2], role: bracketed[4], name: bracketed[5]});
      continue;
    }
    const ariaLine = /-\s+([a-zA-Z][a-zA-Z0-9_-]*)\s+"([^"]+)"[^\n]*\[ref=(e\d+|r\d+)(?:[^\]]*\bid=(u\d+))?/.exec(line);
    if (ariaLine) {
      refs.set(ariaLine[3]!, {role: ariaLine[1], name: ariaLine[2], elementId: ariaLine[4]});
      continue;
    }
    const macLine = /\b(e\d+)\b(?:\s+(u\d+))?\s+(AX[A-Za-z]+|[a-z]+)\s+"([^"]+)"/.exec(line);
    if (macLine) {
      refs.set(macLine[1]!, {elementId: macLine[2], role: macLine[3], name: macLine[4]});
    }
  }
  return refs;
}

function collectToolCalls(messages: readonly TranscriptMessage[]): ToolCallEntry[] {
  const resultsById = new Map<string, TranscriptMessage>();
  for (const message of messages) {
    if (message.role === 'toolResult' && typeof message.toolCallId === 'string') {
      resultsById.set(message.toolCallId, message);
    }
  }
  const calls: ToolCallEntry[] = [];
  for (const message of messages) {
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (!part || typeof part !== 'object') continue;
      const block = part as {type?: unknown; id?: unknown; name?: unknown; arguments?: unknown};
      if (block.type !== 'toolCall' || typeof block.id !== 'string' || typeof block.name !== 'string') continue;
      const args = block.arguments && typeof block.arguments === 'object' && !Array.isArray(block.arguments)
        ? block.arguments as Record<string, unknown>
        : {};
      calls.push({id: block.id, name: block.name, args, result: resultsById.get(block.id)});
    }
  }
  return calls;
}

function normalizeBrowserTarget(raw: unknown, refMap: ReadonlyMap<string, RefDescriptor>): BrowserTarget | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const target = raw as Record<string, unknown>;
  const ref = typeof target.ref === 'string' ? refMap.get(target.ref) : undefined;
  const role = typeof target.role === 'string' && target.role.trim() ? target.role.trim() : ref?.role;
  const name = typeof target.name === 'string' && target.name.trim() ? target.name.trim() : ref?.name;
  const text = typeof target.text === 'string' && target.text.trim() ? target.text.trim() : undefined;
  const placeholder = typeof target.placeholder === 'string' && target.placeholder.trim() ? target.placeholder.trim() : undefined;
  if (!role && !name && !text && !placeholder) return undefined;
  const rawWithin = target.within && typeof target.within === 'object' ? target.within as Record<string, unknown> : undefined;
  const within = rawWithin && (typeof rawWithin.role === 'string' || typeof rawWithin.text === 'string')
    ? {
      ...(typeof rawWithin.role === 'string' ? {role: rawWithin.role} : {}),
      ...(typeof rawWithin.text === 'string' ? {text: rawWithin.text} : {}),
    }
    : undefined;
  return {
    role: role || 'button',
    name: name || text || placeholder || '',
    ...(within ? {within} : {}),
    ...(text ? {text} : {}),
    ...(placeholder ? {placeholder} : {}),
    ...(typeof target.exact === 'boolean' ? {exact: target.exact} : {}),
  };
}

function normalizeExpect(raw: unknown): StepExpect | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const candidate = raw as Record<string, unknown>;
  const expect: StepExpect = {};
  if (typeof candidate.textIncludes === 'string') expect.textIncludes = candidate.textIncludes;
  if (typeof candidate.textGone === 'string') expect.textGone = candidate.textGone;
  if (typeof candidate.urlIncludes === 'string') expect.urlIncludes = candidate.urlIncludes;
  if (typeof candidate.titleIncludes === 'string') expect.titleIncludes = candidate.titleIncludes;
  if (typeof candidate.windowTitle === 'string') expect.windowTitle = candidate.windowTitle;
  if (typeof candidate.value === 'string' || typeof candidate.value === 'number' || typeof candidate.value === 'boolean') expect.value = candidate.value;
  if (typeof candidate.ms === 'number' && Number.isFinite(candidate.ms)) expect.ms = candidate.ms;
  return Object.keys(expect).length ? expect : undefined;
}

function formatWaitMs(ms: number): string {
  if (ms >= 1000 && ms % 1000 === 0) return `${ms / 1000}s`;
  return `${ms}ms`;
}

function intentForBrowserStep(step: Omit<BrowserStep, 'intent'>): string {
  const targetLabel = step.target?.name || step.target?.text || step.target?.placeholder || step.target?.role;
  switch (step.action) {
    case 'open':
    case 'navigate':
      return `Open ${step.url ?? 'page'}`;
    case 'click':
      return `Click ${targetLabel ? `"${targetLabel}"` : 'element'}`;
    case 'type':
      return `Type into ${targetLabel ? `"${targetLabel}"` : 'field'}`;
    case 'select':
      return `Select option in ${targetLabel ? `"${targetLabel}"` : 'menu'}`;
    case 'press':
      return `Press ${step.key ?? 'key'}`;
    case 'hover':
      return `Hover ${targetLabel ? `"${targetLabel}"` : 'element'}`;
    case 'scroll':
      return `Scroll ${step.direction ?? 'down'}`;
    case 'wait':
      return targetLabel ? `Wait for "${targetLabel}"` : `Wait ${formatWaitMs(step.ms ?? 1000)}`;
  }
}

const isPlainBrowserWait = (step: CompiledStep): step is BrowserStep =>
  step.domain === 'browser' && step.action === 'wait' && !step.target && !step.expect;

const isBrowserNav = (step: CompiledStep): step is BrowserStep =>
  step.domain === 'browser' && (step.action === 'open' || step.action === 'navigate');

/** Coalesces redundant consecutive waits, removes no-op/pre-navigation/trailing waits, and deduplicates back-to-back identical navigations. */
export function compactCompiledSteps(rawSteps: readonly CompiledStep[]): CompiledStep[] {
  const compacted: CompiledStep[] = [];
  for (const step of rawSteps) {
    if (isPlainBrowserWait(step) && step.ms !== undefined && step.ms <= 0) continue;

    const prev = compacted.at(-1);
    if (prev && isPlainBrowserWait(prev) && isPlainBrowserWait(step)) {
      const prevMs = prev.ms ?? 1000;
      const nextMs = step.ms ?? 1000;
      const mergedMs = Math.max(prevMs, Math.min(prevMs + nextMs, 5000));
      const merged: BrowserStep = {...prev, ms: mergedMs, intent: `Wait ${formatWaitMs(mergedMs)}`};
      compacted[compacted.length - 1] = merged;
      continue;
    }

    if (
      prev &&
      prev.domain === 'browser' &&
      step.domain === 'browser' &&
      prev.action === 'wait' &&
      step.action === 'wait' &&
      prev.target &&
      step.target &&
      prev.target.role === step.target.role &&
      prev.target.name === step.target.name &&
      !prev.expect &&
      !step.expect
    ) {
      continue;
    }

    // Waiting right before leaving the page for another URL is dead time.
    if (isBrowserNav(step)) {
      while (compacted.length && isPlainBrowserWait(compacted.at(-1)!)) {
        compacted.pop();
      }
      const beforeNav = compacted.at(-1);
      if (beforeNav && isBrowserNav(beforeNav) && beforeNav.url && beforeNav.url === step.url) {
        continue;
      }
    }

    compacted.push(step);
  }

  // Trailing plain waits after the final real action have no observable follow-up step.
  while (compacted.length && isPlainBrowserWait(compacted.at(-1)!)) {
    compacted.pop();
  }
  return compacted;
}

function intentForMacStep(step: Omit<MacStep, 'intent'>): string {
  const appLabel = step.app || step.bundleId;
  if (step.action === 'open') return `Open ${appLabel}`;
  if (step.menu) {
    const pathText = Array.isArray(step.menu) ? step.menu.join(' › ') : step.menu;
    return `Choose ${pathText} in ${appLabel}`;
  }
  if (step.action === 'keys') {
    if (step.keys?.length) return `Press ${step.keys.join('+')} in ${appLabel}`;
    return `Type text in ${appLabel}`;
  }
  const control = step.name || step.identifier || step.elementId || step.role || 'control';
  if (step.action === 'setValue' || step.action === 'replaceText') return `Set "${control}" in ${appLabel}`;
  return `${step.action === 'press' ? 'Click' : step.action[0]!.toUpperCase() + step.action.slice(1)} "${control}" in ${appLabel}`;
}

/** Extracts verified repeatable steps from an Aux chat's transcript messages. */
export function extractChatSteps(messages: readonly TranscriptMessage[]): CompiledStep[] {
  const calls = collectToolCalls(messages);
  const steps: CompiledStep[] = [];
  const surfaceUrl = new Map<string, string>();
  const surfaceRefs = new Map<string, Map<string, RefDescriptor>>();
  const windowInfo = new Map<number, {bundleId: string; app?: string; windowTitle?: string}>();
  const windowRefs = new Map<number, Map<string, RefDescriptor>>();

  const mergeRefs = <K>(map: Map<K, Map<string, RefDescriptor>>, key: K, text: string) => {
    const parsed = parseRefsFromText(text);
    if (!parsed.size) return;
    const current = map.get(key) ?? new Map<string, RefDescriptor>();
    for (const [ref, desc] of parsed) current.set(ref, desc);
    map.set(key, current);
  };

  for (const call of calls) {
    // Only compile verified actions that succeeded.
    if (!call.result || call.result.isError) continue;
    const details = call.result.details ?? {};
    const resultText = textOfContent(call.result.content);

    if (call.name === 'browser_open') {
      const url = typeof call.args.url === 'string' ? call.args.url.trim() : '';
      const handle = typeof details.handle === 'string' ? details.handle : typeof details.surfaceId === 'string' ? details.surfaceId : '';
      if (url) surfaceUrl.set(handle, url);
      mergeRefs(surfaceRefs, handle, resultText);
      if (url) {
        const base: Omit<BrowserStep, 'intent'> = {domain: 'browser', action: 'open', url};
        steps.push({...base, intent: intentForBrowserStep(base)});
      }
      continue;
    }

    if (call.name === 'browser_observe') {
      const handle = typeof call.args.handle === 'string' ? call.args.handle
        : typeof call.args.surfaceId === 'string' ? call.args.surfaceId
        : typeof details.handle === 'string' ? details.handle : '';
      mergeRefs(surfaceRefs, handle, resultText);
      continue;
    }

    if (call.name === 'browser_act') {
      const handle = typeof call.args.handle === 'string' ? call.args.handle
        : typeof call.args.surfaceId === 'string' ? call.args.surfaceId : '';
      const refMap = surfaceRefs.get(handle) ?? surfaceRefs.get('') ?? new Map<string, RefDescriptor>();
      const actions = Array.isArray(call.args.actions)
        ? call.args.actions
        : typeof call.args.action === 'string' || typeof call.args.type === 'string'
          ? [call.args]
          : [];
      const batchResults = Array.isArray(details.steps)
        ? (details.steps as {index?: unknown; status?: unknown}[])
        : undefined;
      for (const [actionIdx, rawAction] of actions.entries()) {
        if (!rawAction || typeof rawAction !== 'object') continue;
        const stepOutcome = batchResults?.find(entry => entry?.index === actionIdx) ?? batchResults?.[actionIdx];
        if (stepOutcome && typeof stepOutcome.status === 'string' && stepOutcome.status !== 'ok') continue;
        const actionObj = rawAction as Record<string, unknown>;
        const rawType = String(actionObj.type ?? actionObj.action ?? '');
        const normalizedType = rawType === 'key' ? 'press' : rawType;
        if (!['navigate', 'click', 'type', 'select', 'press', 'hover', 'scroll', 'wait'].includes(normalizedType)) continue;
        const action = normalizedType as BrowserStep['action'];
        const rawTarget = actionObj.target
          ?? (actionObj.waitFor as {target?: unknown} | undefined)?.target
          ?? (typeof actionObj.ref === 'string' ? {ref: actionObj.ref} : undefined);
        const target = normalizeBrowserTarget(rawTarget, refMap);
        // Require a resolvable target for interactive steps so compiled steps never rely on dead ephemeral refs.
        if (['click', 'type', 'select', 'hover'].includes(action) && !target) continue;
        const url = typeof actionObj.url === 'string' ? actionObj.url : surfaceUrl.get(handle);
        if (action === 'navigate' && typeof actionObj.url === 'string' && handle) surfaceUrl.set(handle, actionObj.url);
        const expect = normalizeExpect(actionObj.expect);
        const base: Omit<BrowserStep, 'intent'> = {
          domain: 'browser',
          action,
          ...(url ? {url} : {}),
          ...(target ? {target} : {}),
          ...(typeof actionObj.text === 'string' ? {text: actionObj.text} : {}),
          ...(typeof actionObj.value === 'string' ? {value: actionObj.value} : {}),
          ...(typeof actionObj.key === 'string' ? {key: actionObj.key} : {}),
          ...(actionObj.direction === 'up' || actionObj.direction === 'down' || actionObj.direction === 'left' || actionObj.direction === 'right'
            ? {direction: actionObj.direction} : {}),
          ...(typeof actionObj.amount === 'number' ? {amount: actionObj.amount} : {}),
          ...(typeof actionObj.ms === 'number' ? {ms: actionObj.ms} : {}),
          ...(expect ? {expect} : {}),
        };
        steps.push({...base, intent: intentForBrowserStep(base)});
      }
      if (handle) mergeRefs(surfaceRefs, handle, resultText);
      continue;
    }

    if (call.name === 'mac_open') {
      const app = typeof call.args.app === 'string' ? call.args.app.trim() : typeof details.app === 'string' ? details.app : undefined;
      const bundleId = typeof call.args.bundleId === 'string' ? call.args.bundleId
        : typeof details.bundleId === 'string' ? details.bundleId : app ?? '';
      const windowId = typeof details.windowId === 'number' ? details.windowId : undefined;
      if (windowId !== undefined && bundleId) {
        windowInfo.set(windowId, {bundleId, ...(app ? {app} : {}), ...(typeof details.title === 'string' ? {windowTitle: details.title} : {})});
        mergeRefs(windowRefs, windowId, resultText);
      }
      if (bundleId) {
        const openBase: Omit<MacStep, 'intent'> = {domain: 'mac', action: 'open', bundleId, ...(app ? {app} : {})};
        steps.push({...openBase, intent: intentForMacStep(openBase)});
      }
      const inlineSteps = Array.isArray(call.args.steps) ? call.args.steps : [];
      if (inlineSteps.length && bundleId) {
        const refMap = windowId !== undefined ? windowRefs.get(windowId) ?? new Map<string, RefDescriptor>() : new Map<string, RefDescriptor>();
        extractMacActionSteps(inlineSteps, {bundleId, app}, refMap, steps);
      }
      continue;
    }

    if (call.name === 'mac_observe') {
      const windowId = typeof call.args.windowId === 'number' ? call.args.windowId : typeof details.windowId === 'number' ? details.windowId : undefined;
      if (windowId !== undefined) {
        if (typeof details.bundleId === 'string' || typeof details.app === 'string') {
          windowInfo.set(windowId, {
            bundleId: typeof details.bundleId === 'string' ? details.bundleId : windowInfo.get(windowId)?.bundleId ?? String(details.app),
            ...(typeof details.app === 'string' ? {app: details.app} : {}),
          });
        }
        mergeRefs(windowRefs, windowId, resultText);
      }
      continue;
    }

    if (call.name === 'mac_act') {
      const windowId = typeof call.args.windowId === 'number' ? call.args.windowId : undefined;
      const info = windowId !== undefined ? windowInfo.get(windowId) : undefined;
      const bundleId = typeof call.args.bundleId === 'string' ? call.args.bundleId
        : typeof details.bundleId === 'string' ? details.bundleId : info?.bundleId ?? '';
      if (!bundleId) continue;
      const refMap = windowId !== undefined ? windowRefs.get(windowId) ?? new Map<string, RefDescriptor>() : new Map<string, RefDescriptor>();
      const rawSteps = Array.isArray(call.args.steps) ? call.args.steps : [call.args];
      extractMacActionSteps(rawSteps, {bundleId, app: info?.app, windowTitle: info?.windowTitle}, refMap, steps);
      if (windowId !== undefined) mergeRefs(windowRefs, windowId, resultText);
      continue;
    }

    if (call.name === 'mac_keys') {
      const windowId = typeof call.args.windowId === 'number' ? call.args.windowId : undefined;
      const info = windowId !== undefined ? windowInfo.get(windowId) : undefined;
      const bundleId = typeof call.args.bundleId === 'string' ? call.args.bundleId : info?.bundleId ?? '';
      if (!bundleId) continue;
      const keys = Array.isArray(call.args.keys) ? call.args.keys.filter((k): k is string => typeof k === 'string') : undefined;
      const text = typeof call.args.text === 'string' ? call.args.text : undefined;
      if (!keys?.length && text === undefined) continue;
      const base: Omit<MacStep, 'intent'> = {
        domain: 'mac',
        action: 'keys',
        bundleId,
        ...(info?.app ? {app: info.app} : {}),
        ...(keys?.length ? {keys} : {}),
        ...(text !== undefined ? {text} : {}),
      };
      steps.push({...base, intent: intentForMacStep(base)});
      continue;
    }

    if (call.name === 'bash') {
      const command = typeof call.args.command === 'string' ? call.args.command.trim() : '';
      if (!command) continue;
      const cwd = typeof call.args.cwd === 'string' && call.args.cwd.trim() ? call.args.cwd.trim() : undefined;
      const step: ShellStep = {
        domain: 'shell',
        command,
        ...(cwd ? {cwd} : {}),
        expectExitCode: 0,
        intent: `Run command: ${command.length > 64 ? `${command.slice(0, 61)}…` : command}`,
      };
      steps.push(step);
      continue;
    }

    if (call.name === 'write_file' || call.name === 'write') {
      const filePath = typeof call.args.path === 'string' ? call.args.path.trim() : typeof call.args.file_path === 'string' ? call.args.file_path.trim() : '';
      const content = typeof call.args.content === 'string' ? call.args.content : undefined;
      if (!filePath || content === undefined) continue;
      const step: FileStep = {
        domain: 'file',
        op: 'write',
        path: filePath,
        content,
        intent: `Write file ${filePath}`,
      };
      steps.push(step);
    }
  }

  return compactCompiledSteps(steps);
}

function extractMacActionSteps(
  rawSteps: readonly unknown[],
  info: {bundleId: string; app?: string | undefined; windowTitle?: string | undefined},
  refMap: ReadonlyMap<string, RefDescriptor>,
  out: CompiledStep[],
) {
  for (const raw of rawSteps) {
    if (!raw || typeof raw !== 'object') continue;
    const stepObj = raw as Record<string, unknown>;
    const ref = typeof stepObj.ref === 'string' ? refMap.get(stepObj.ref) : undefined;
    const elementId = typeof stepObj.elementId === 'string' ? stepObj.elementId : ref?.elementId;
    const name = typeof stepObj.name === 'string' && stepObj.name.trim() ? stepObj.name.trim() : ref?.name;
    const role = typeof stepObj.role === 'string' && stepObj.role.trim() ? stepObj.role.trim() : ref?.role;
    const menu = typeof stepObj.menu === 'string' || Array.isArray(stepObj.menu) ? stepObj.menu as string | string[] : undefined;
    const windowOp = typeof stepObj.window === 'string' ? stepObj.window : undefined;
    if (!elementId && !name && !menu && !windowOp) continue;
    const rawAction = typeof stepObj.action === 'string'
      ? stepObj.action
      : menu ? 'menu' : windowOp ? 'window' : stepObj.value !== undefined ? 'setValue' : 'press';
    const action = (['open', 'press', 'setValue', 'replaceText', 'select', 'menu', 'keys', 'wait', 'focus', 'click', 'window'].includes(rawAction)
      ? rawAction : 'press') as MacStep['action'];
    const expect = normalizeExpect(stepObj.expect);
    const base: Omit<MacStep, 'intent'> = {
      domain: 'mac',
      action,
      bundleId: info.bundleId,
      ...(info.app ? {app: info.app} : {}),
      ...(info.windowTitle ? {windowTitle: info.windowTitle} : {}),
      ...(elementId ? {elementId} : {}),
      ...(name ? {name} : {}),
      ...(role ? {role} : {}),
      ...(typeof stepObj.within === 'string' && stepObj.within.trim() ? {within: stepObj.within.trim()} : {}),
      ...(typeof stepObj.nth === 'number' ? {nth: stepObj.nth} : {}),
      ...(typeof stepObj.identifier === 'string' && stepObj.identifier.trim() ? {identifier: stepObj.identifier.trim()} : {}),
      ...(menu ? {menu} : {}),
      ...(typeof stepObj.value === 'string' || typeof stepObj.value === 'number' || typeof stepObj.value === 'boolean' ? {value: stepObj.value} : {}),
      ...(typeof stepObj.text === 'string' ? {text: stepObj.text} : {}),
      ...(windowOp ? {windowOp} : {}),
      ...(expect ? {expect} : {}),
    };
    out.push({...base, intent: intentForMacStep(base)});
  }
}

function classifyParam(value: ParamValue, contextLabel: string, fieldHint?: string): {baseName: string; label: string; kind: ParamKind} {
  if (typeof value === 'number') {
    const slug = slugifyPlaybookName(contextLabel).replace(/-/g, '_');
    return {baseName: slug || 'number', label: contextLabel || 'Number', kind: 'number'};
  }
  if (typeof value === 'boolean') {
    const slug = slugifyPlaybookName(contextLabel).replace(/-/g, '_');
    return {baseName: slug || 'flag', label: contextLabel || 'Option', kind: 'boolean'};
  }
  const trimmed = value.trim();
  if (DATE_PATTERN.test(trimmed)) return {baseName: 'date', label: contextLabel || 'Date', kind: 'date'};
  if (EMAIL_PATTERN.test(trimmed)) return {baseName: 'email', label: contextLabel || 'Email', kind: 'email'};
  if (URL_PATTERN.test(trimmed)) return {baseName: 'url', label: contextLabel || 'URL', kind: 'url'};
  if (PATH_PATTERN.test(trimmed)) return {baseName: 'file_path', label: contextLabel || 'File path', kind: 'path'};
  if (FILENAME_PATTERN.test(trimmed)) return {baseName: 'filename', label: contextLabel || 'Filename', kind: 'filename'};
  if (fieldHint === 'searchbox' || SEARCH_LABEL.test(contextLabel)) {
    return {baseName: 'query', label: contextLabel || 'Search query', kind: 'query'};
  }
  const cleanLabel = contextLabel.trim();
  const slug = cleanLabel ? slugifyPlaybookName(cleanLabel).replace(/-/g, '_') : 'input';
  return {baseName: slug || 'input', label: cleanLabel || 'Input', kind: 'text'};
}

/** Detects variable inputs (dates, filenames/paths, search queries, URLs, emails, typed values) and converts steps into parameterized templates with defaults. */
export function parameterizeSteps(rawSteps: readonly CompiledStep[]): {steps: CompiledStep[]; params: PlaybookParam[]} {
  const steps = structuredClone(rawSteps) as CompiledStep[];
  const params: PlaybookParam[] = [];
  const byValue = new Map<string, PlaybookParam>();
  const usedNames = new Set<string>();

  const uniqueName = (base: string) => {
    const clean = base.replace(/[^a-zA-Z0-9_]/g, '_').replace(/^_+|_+$/g, '') || 'input';
    if (!usedNames.has(clean)) {
      usedNames.add(clean);
      return clean;
    }
    for (let suffix = 2; ; suffix++) {
      const candidate = `${clean}_${suffix}`;
      if (!usedNames.has(candidate)) {
        usedNames.add(candidate);
        return candidate;
      }
    }
  };

  const registerParam = (
    value: ParamValue,
    contextLabel: string,
    location?: ParamLocation,
    fieldHint?: string,
  ): PlaybookParam => {
    const key = `${typeof value}:${String(value)}`;
    const existing = byValue.get(key);
    if (existing) {
      if (location) (existing.locations ??= []).push(location);
      return existing;
    }
    const {baseName, label, kind} = classifyParam(value, contextLabel, fieldHint);
    const param: PlaybookParam = {
      name: uniqueName(baseName),
      label,
      type: typeof value as 'string' | 'number' | 'boolean',
      kind,
      defaultValue: value,
      required: false,
      ...(location ? {locations: [location]} : {}),
    };
    byValue.set(key, param);
    params.push(param);
    return param;
  };

  const parameterizeInlineValues = (rawText: string, contextLabel: string): string => {
    let result = rawText;
    // Detect ISO dates embedded in commands, filenames, or URLs.
    result = result.replace(/\b(\d{4}-\d{2}-\d{2})\b/g, date => {
      const param = registerParam(date, 'Date');
      return `{{${param.name}}}`;
    });
    // Detect explicit filenames or output paths in shell commands (e.g. `-o report.csv`, `"Exported report.csv"`, `> /tmp/out.json`).
    result = result.replace(/(?:^|[\s'"=(])((?:\/|~\/|\.\/)[^\s'"]+\.[a-zA-Z0-9]{1,8}|[a-zA-Z0-9][a-zA-Z0-9._-]*\.(?:csv|json|pdf|md|txt|xlsx?|png|zip))(?=$|[\s'",;)])/g, (match, token: string) => {
      const param = registerParam(token, contextLabel);
      return match.replace(token, `{{${param.name}}}`);
    });
    return result;
  };

  for (const [index, step] of steps.entries()) {
    if (step.domain === 'browser') {
      const fieldLabel = step.target?.name || step.target?.placeholder || `Step ${index + 1} input`;
      if (typeof step.text === 'string' && step.text.trim()) {
        const param = registerParam(step.text, fieldLabel, [index, 'text'], step.target?.role);
        step.text = `{{${param.name}}}`;
      }
      if (typeof step.value === 'string' && step.value.trim()) {
        const param = registerParam(step.value, fieldLabel, [index, 'value'], step.target?.role);
        step.value = `{{${param.name}}}`;
      }
      if ((step.action === 'open' || step.action === 'navigate') && typeof step.url === 'string') {
        const parsed = URL.parse(step.url);
        if (parsed) {
          let changed = false;
          for (const [key, val] of [...parsed.searchParams.entries()]) {
            if (!val.trim()) continue;
            if (SEARCH_LABEL.test(key) || DATE_PATTERN.test(val) || key === 'q' || key === 'query' || key === 'date' || key === 'from' || key === 'to') {
              const param = registerParam(val, key === 'q' ? 'Search query' : key, undefined, key === 'q' ? 'searchbox' : undefined);
              parsed.searchParams.set(key, `__AUX_PARAM_${param.name}__`);
              changed = true;
            }
          }
          if (changed) {
            step.url = parsed.toString().replace(/__AUX_PARAM_([a-zA-Z0-9_]+)__/g, '{{$1}}');
          }
        }
      }
      if (step.expect) {
        for (const key of ['value', 'textIncludes', 'urlIncludes', 'titleIncludes'] as const) {
          const val = step.expect[key];
          if (typeof val !== 'string' || !val) continue;
          const exact = byValue.get(`string:${val}`);
          if (exact) {
            (exact.locations ??= []).push([index, 'expect', key]);
            step.expect[key] = `{{${exact.name}}}`;
            continue;
          }
          for (const param of params) {
            if (typeof param.defaultValue === 'string' && param.defaultValue.length >= 3 && val.includes(param.defaultValue)) {
              step.expect[key] = val.replaceAll(param.defaultValue, `{{${param.name}}}`);
              break;
            }
          }
        }
      }
    } else if (step.domain === 'mac') {
      const fieldLabel = step.name || step.identifier || `Step ${index + 1} value`;
      if (step.value !== undefined && (typeof step.value === 'string' ? step.value.trim() !== '' : true)) {
        const param = registerParam(step.value, fieldLabel, [index, 'value'], step.role);
        step.value = typeof step.value === 'string' ? `{{${param.name}}}` : step.value;
      }
      if (typeof step.text === 'string' && step.text.trim()) {
        const param = registerParam(step.text, fieldLabel, [index, 'text'], step.role);
        step.text = `{{${param.name}}}`;
      }
      if (step.expect) {
        for (const key of ['value', 'textIncludes'] as const) {
          const val = step.expect[key];
          if (typeof val !== 'string' || !val) continue;
          const exact = byValue.get(`string:${val}`);
          if (exact) {
            (exact.locations ??= []).push([index, 'expect', key]);
            step.expect[key] = `{{${exact.name}}}`;
          }
        }
      }
    } else if (step.domain === 'shell') {
      step.command = parameterizeInlineValues(step.command, 'Output file');
    } else if (step.domain === 'file') {
      const pathParam = registerParam(step.path, 'File path', [index, 'path']);
      step.path = `{{${pathParam.name}}}`;
      if (step.destination) {
        const destParam = registerParam(step.destination, 'Destination path', [index, 'destination']);
        step.destination = `{{${destParam.name}}}`;
      }
    }
  }

  return {steps, params};
}

/** Checks if a completed chat can be compiled to a Fast Action and generates its parameterized draft. */
export function previewChatPlaybook(
  messages: readonly TranscriptMessage[],
  options: {title?: string | undefined; space?: string | undefined} = {},
): ChatCompilePreview {
  const extracted = extractChatSteps(messages);
  const domains = [...new Set(extracted.map(step => step.domain))];
  if (!extracted.length) return {eligible: false, stepCount: 0, domains: []};
  const {steps, params} = parameterizeSteps(extracted);
  const kind = inferPlaybookKind(steps);
  const target = summarizePlaybookTarget(steps);
  const name = options.title?.trim() || `Run ${target}`;
  const description = `${steps.length} deterministic ${steps.length === 1 ? 'step' : 'steps'} on ${target}`;
  return {
    eligible: true,
    stepCount: steps.length,
    domains,
    draft: {
      name,
      description,
      kind,
      space: options.space?.trim() || 'home',
      target,
      params,
      steps,
    },
  };
}
