import assert from 'node:assert/strict';
import test from 'node:test';
import type {ToolStep} from '../rows.ts';
import {toolBody} from './step-presentation.ts';

function failedBrowserAct(code: string, type = 'click'): ToolStep {
  return {
    id: 'step-1',
    name: 'browser_act',
    arguments: {handle: 's1', actions: [{type, target: {ref: 'd1:1'}}]},
    state: 'error',
    result: {
      content: [{type: 'text', text: `1. ${type}: failed (${code})`}],
      details: {steps: [{index: 0, type, status: 'failed', error: {code}}]},
    },
    interactions: [],
  } as unknown as ToolStep;
}

test('browser_act failures map specific error codes to clear messages instead of generic fallback', () => {
  const cases: [string, string][] = [
    ['not-interactable', 'That control isn’t ready to interact with right now.'],
    ['no-effect', 'The action didn’t change the page.'],
    ['not-found', 'Aux couldn’t find that element on the page.'],
    ['expectation-unmet', 'The page didn’t reach the expected state after the action.'],
    ['timeout', 'The page didn’t respond in time.'],
    ['blocked-origin', 'Aux can’t act on that site in this tab.'],
    ['blocked-policy', 'Aux isn’t allowed to do that on this page.'],
    ['invalid-action', 'The action parameters weren’t valid for this control.'],
    ['invalid-params', 'The action parameters weren’t valid for this control.'],
    ['unsupported', 'This browser build doesn’t support that action.'],
    ['paused', 'You took over the tab, so Aux paused.'],
    ['session-closed', 'The browser session closed before the action finished.'],
  ];
  for (const [code, expected] of cases) {
    const body = toolBody(failedBrowserAct(code));
    assert.deepEqual(body, {kind: 'output', text: expected}, `expected specific message for ${code}`);
  }
  assert.deepEqual(
    toolBody(failedBrowserAct('not-interactable', 'scroll')),
    {kind: 'output', text: 'The page can’t scroll any further that way.'},
  );
});
