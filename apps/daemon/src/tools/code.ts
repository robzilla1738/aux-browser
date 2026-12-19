import {Type} from 'typebox';
import {ISSUE_TOOL, ISSUE_TOOL_NAME, PULL_REQUEST_TOOL, PULL_REQUEST_TOOL_NAME} from '../prompts/code.ts';
import {text, type Tool, type ToolResult} from './common.ts';

/** What the namespace answers; `ask(reason, args)` resolves once the user allows the action and throws otherwise. */
type Ask = (reason: string, args: Record<string, unknown>) => Promise<void>;
type Act = (input: Record<string, unknown>, ask: Ask) => Promise<{text: string; details?: Record<string, unknown>}>;
export interface CodeToolsHost {
  simulator?(input: Record<string, unknown>): Promise<ToolResult>;
  /** Starts a dev server for the chat (tools/dev-server.ts), its command line made by `sandboxed`. */
  devServer?(input: import('./dev-server.ts').DevServerStart): Promise<import('./dev-server.ts').DevServerAnswer>;
  pullRequest: Act;
  issue: Act;
  /** The chat's yes for an outward action (its access, a kept "always", or a card); resolves on allow, throws the refusal otherwise. */
  ask(toolCallId: string, tool: string, reason: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<void>;
}

const actions = (...names: string[]) => Type.Union(names.map(name => Type.Literal(name)));
const number = (description?: string) => Type.Optional(Type.Integer({minimum: 1, ...description ? {description} : {}}));
const body = (description: string) => Type.Optional(Type.String({maxLength: 65_536, description}));
const issueNames = () => Type.Optional(Type.Array(Type.String({minLength: 1, maxLength: 100}), {maxItems: 50}));
/** Which part of a list to read: `offset` skips the first ones (oldest first), `limit` takes at most that many. */
const offset = (description: string) => Type.Optional(Type.Integer({minimum: 0, description}));
const limit = (description: string) => Type.Optional(Type.Integer({minimum: 1, description}));

export function createCodeTools(host: CodeToolsHost): Tool<Record<string, unknown>>[] {
  const tool = (name: string, label: string, description: string, parameters: Tool['parameters'], act: Act): Tool<Record<string, unknown>> => ({name, label, description, parameters,
    async execute(toolCallId, input, signal) {
      // The card names the action, so "always" for it is that action's (a comment, a push) and not the whole tool.
      const answer = await act(input, (reason, args) => host.ask(toolCallId, name, reason, {action: input.action, ...args}, signal));
      return text(answer.text, answer.details);
    }});
  return [
    tool(PULL_REQUEST_TOOL_NAME, 'Pull request', PULL_REQUEST_TOOL.description, Type.Object({
      action: actions('read', 'logs', 'watch', 'unwatch', 'rerun', 'merge', 'comment', 'push', 'create', 'stack', 'guide', 'reviewDiff', 'draftReview', 'readReview', 'submitReview', 'discardReview', 'reviewActivity', 'markViewed', 'markUnviewed', 'replyThread', 'resolveThread', 'reopenThread'), number: number(PULL_REQUEST_TOOL.params.number),
      check: Type.Optional(Type.String({maxLength: 200, description: PULL_REQUEST_TOOL.params.check})),
      method: Type.Optional(Type.Union([Type.Literal('merge'), Type.Literal('squash'), Type.Literal('rebase')], {description: PULL_REQUEST_TOOL.params.method})),
      message: Type.Optional(Type.String({maxLength: 65_536, description: PULL_REQUEST_TOOL.params.message})), title: Type.Optional(Type.String({maxLength: 300})),
      paths: Type.Optional(Type.Array(Type.String({minLength: 1, maxLength: 4096}), {minItems: 1, description: PULL_REQUEST_TOOL.params.paths})),
      all: Type.Optional(Type.Literal(true, {description: PULL_REQUEST_TOOL.params.all})),
      path: Type.Optional(Type.String({maxLength: 4096, description: 'reviewDiff: exact changed file path. Omit to list files.'})),
      generate: Type.Optional(Type.Boolean({description: 'guide: set true to make a new guide. Give the head and base from reviewDiff.'})),
      head: Type.Optional(Type.String({pattern: '^[a-fA-F0-9]{40}$', description: 'draftReview: head commit returned by reviewDiff.'})),
      base: Type.Optional(Type.String({pattern: '^[a-fA-F0-9]{40}$', description: 'draftReview: base commit returned by reviewDiff.'})),
      verdict: Type.Optional(actions('comment', 'approve', 'requestChanges')),
      threadId: Type.Optional(Type.String({maxLength: 300, description: 'Exact GitHub thread ID from reviewActivity.'})),
      draftId: Type.Optional(Type.String({format: 'uuid', description: 'The exact saved review draft to replace, submit, or discard.'})),
      notes: Type.Optional(Type.Array(Type.Object({path: Type.String({maxLength: 4096}), side: actions('LEFT', 'RIGHT'),
        line: Type.Integer({minimum: 1}), startLine: number('Optional first line, on the same diff side.'),
        body: Type.String({minLength: 1, maxLength: 65_536})}))),
      offset: offset(PULL_REQUEST_TOOL.params.offset), limit: limit(PULL_REQUEST_TOOL.params.limit),
      body: body(PULL_REQUEST_TOOL.params.body)}), host.pullRequest),
    tool(ISSUE_TOOL_NAME, 'Issue', ISSUE_TOOL.description, Type.Object({
      action: actions('list', 'read', 'comment', 'link', 'unlink', 'create', 'edit', 'close', 'reopen'), number: number(),
      state: Type.Optional(Type.Union([Type.Literal('open'), Type.Literal('closed'), Type.Literal('all')])),
      title: Type.Optional(Type.String({minLength: 1, maxLength: 256})),
      reason: Type.Optional(actions('completed', 'not planned')),
      addLabels: issueNames(), removeLabels: issueNames(), addAssignees: issueNames(), removeAssignees: issueNames(),
      offset: offset(ISSUE_TOOL.params.offset), limit: limit(ISSUE_TOOL.params.limit),
      query: Type.Optional(Type.String({maxLength: 1000, description: ISSUE_TOOL.params.query})), body: body(ISSUE_TOOL.params.body)}), host.issue),
  ];
}


export function simulatorTool(act: NonNullable<CodeToolsHost['simulator']>): Tool {
  const coordinate = Type.Optional(Type.Number({minimum: 0, maximum: 1}));
  return {
    name: 'simulator', label: 'Simulator',
    description: 'List installed iOS simulators and connected Android emulators/devices, boot a device and use its screen inside Aux. Use the requested deviceId from list, defaulting to the chat’s selectedId. The simulator accepts input in the background without taking Mac focus. Every visual action returns a screenshot. Use inspect to read visible accessibility labels and identifiers, then tap by exact label or identifier. Tap, swipe, and drag coordinates are fractions from the top left (0 to 1). Set durationMs to hold a press or control swipe/drag speed. Supports launch/relaunch by bundleId, openUrl/deep links, shake, reboot, setLocation, push notifications, setAppearance, setTextSize, setVoiceOver, getState, and live logs.',
    parameters: Type.Object({
      action: actions(
        'list', 'boot', 'observe', 'inspect', 'launch', 'relaunch',
        'tap', 'swipe', 'drag', 'type', 'home', 'back', 'rotate', 'key',
        'shake', 'reboot', 'openUrl', 'setLocation', 'push',
        'setAppearance', 'setTextSize', 'setVoiceOver', 'getState', 'logs',
      ),
      key: Type.Optional(actions('Backspace', 'Enter', 'Tab', 'Space', 'Home', 'End', 'Back', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Escape', 'Delete')),
      direction: Type.Optional(actions('left', 'right')),
      deviceId: Type.Optional(Type.String({minLength: 1, maxLength: 160})), x: coordinate, y: coordinate, toX: coordinate, toY: coordinate,
      durationMs: Type.Optional(Type.Integer({minimum: 1, maximum: 10000})),
      label: Type.Optional(Type.String({minLength: 1, maxLength: 256})), identifier: Type.Optional(Type.String({minLength: 1, maxLength: 256})),
      text: Type.Optional(Type.String({minLength: 1, maxLength: 256})), bundleId: Type.Optional(Type.String({maxLength: 200})),
      latitude: Type.Optional(Type.Number({minimum: -90, maximum: 90})), longitude: Type.Optional(Type.Number({minimum: -180, maximum: 180})),
      clear: Type.Optional(Type.Boolean()), payload: Type.Optional(Type.String({minLength: 2, maxLength: 4096})),
      url: Type.Optional(Type.String({minLength: 1, maxLength: 2048})),
      appearance: Type.Optional(actions('light', 'dark')),
      textSize: Type.Optional(Type.String({minLength: 1, maxLength: 64})),
      enabled: Type.Optional(Type.Boolean()),
      query: Type.Optional(Type.String({maxLength: 256})),
      limit: Type.Optional(Type.Integer({minimum: 10, maximum: 500})),
    }),
    execute: (_callId, input) => act(input),
  };
}
