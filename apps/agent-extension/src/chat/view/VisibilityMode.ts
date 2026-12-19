// Tool & step visibility modes for chat runs: Show all | Hide successful | Hide all | Zen.
// All hidden steps and Zen-held intermediate prose temporarily reveal when ⌘F (FindContext) matches.
import {createContext} from 'react';
import type {RunItem, Step} from '../rows.ts';
import {TOOL_VISIBILITY_MODES} from '../../../../shared/page-storage-keys.ts';
import type {VisibilityMode} from '../frame/tool-visibility.ts';
import {showsImageCard} from './image-gen.ts';
import {shellExitCode} from './step-presentation.ts';
import {isSpawn} from './subagents.ts';
import {stepMatches} from './turns.ts';

export type {VisibilityMode} from '../frame/tool-visibility.ts';

export function nextVisibilityMode(current: VisibilityMode): VisibilityMode {
  const index = TOOL_VISIBILITY_MODES.indexOf(current);
  return TOOL_VISIBILITY_MODES[(index + 1) % TOOL_VISIBILITY_MODES.length]!;
}

export const VisibilityModeContext = createContext<VisibilityMode>('show-all');

/** True for completed tool calls that succeeded with exit 0 (or no exit code) and are not subagents or image cards. */
export function isSuccessfulToolStep(step: Step): boolean {
  if (step.kind !== 'tool') return false;
  if (step.state !== 'done') return false;
  if (isSpawn(step) || showsImageCard(step)) return false;
  const code = shellExitCode(step);
  return code === undefined || code === 0;
}

/** Whether a step should remain visible under `mode`, always preserving waiting approvals and ⌘F matches. */
export function isStepVisible(step: Step, mode: VisibilityMode, isFound: boolean): boolean {
  if (isFound) return true;
  if (step.kind === 'tool' && step.state === 'waiting') return true;
  // The delivered attachment is part of the reply, even when tool activity is hidden.
  if (step.kind === 'tool' && step.name === 'attach_image' && showsImageCard(step)) return true;
  if (mode === 'show-all') return true;
  if (mode === 'hide-successful') return !isSuccessfulToolStep(step);
  // 'hide-all' and 'zen' hide non-waiting tool/thinking steps unless matched by ⌘F.
  return false;
}

export type FilteredRun = {
  items: RunItem[];
  hiddenStepCount: number;
  hiddenProseCount: number;
  zenHolding: boolean;
};

/** Filters an assistant run's items according to the active visibility mode and ⌘F search query. */
export function filterRunForVisibility(
  items: readonly RunItem[],
  options: {
    mode: VisibilityMode;
    isStreaming: boolean;
    isTurnEnd: boolean;
    found: string;
    stepMatchesFn?: (step: Step, needle: string) => boolean;
  },
): FilteredRun {
  const {mode, isStreaming, isTurnEnd, found} = options;
  const matchesStep = options.stepMatchesFn ?? stepMatches;
  if (mode === 'show-all') {
    return {items: [...items], hiddenStepCount: 0, hiddenProseCount: 0, zenHolding: false};
  }

  const needle = found.trim().toLowerCase();
  const contentMatches = (text: string) => Boolean(needle) && text.toLowerCase().includes(needle);
  const lastContent = items.findLast(item => item.kind === 'content');
  const zenActive = mode === 'zen' && (isStreaming || !isTurnEnd);

  let hiddenStepCount = 0;
  let hiddenProseCount = 0;
  const visible: RunItem[] = [];

  for (const item of items) {
    if (item.kind === 'error' || item.kind === 'question') {
      visible.push(item);
      continue;
    }
    if (item.kind === 'steps') {
      const kept = item.steps.filter(step => {
        const isFound = Boolean(needle) && matchesStep(step, needle);
        const keep = isStepVisible(step, mode, isFound);
        if (!keep) hiddenStepCount += 1;
        return keep;
      });
      if (kept.length > 0) visible.push({...item, steps: kept});
      continue;
    }
    // item.kind === 'content'
    if (mode === 'zen') {
      const isFinalAnswer = isTurnEnd && !isStreaming && item === lastContent;
      if (!isFinalAnswer && !contentMatches(item.text)) {
        hiddenProseCount += 1;
        continue;
      }
    }
    visible.push(item);
  }

  return {
    items: visible,
    hiddenStepCount,
    hiddenProseCount,
    zenHolding: zenActive && (hiddenStepCount > 0 || hiddenProseCount > 0 || visible.length === 0),
  };
}
