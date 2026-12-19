

export const BASH_TEXT = {
  /** After a foreground command's output when it ran out of time. */
  timedOut: (seconds: number) => `[Command timed out after ${seconds}s and was stopped. For a longer command, set yield_ms and check progress through bash_interact.]`,
} as const;

export const BACKGROUND_TEXT = {
  closed: 'Background terminals are closed: the chat or the daemon is stopping.',
  tooMany: (running: number) => `${running} background terminals are active. Use bg_kill to free a slot before starting another.`,
  killed: (label: string, how: string) => `Killed ${label} (${how}).`,
  endedFirst: (label: string, how: string) => `${label} exited on its own before the kill landed (${how}).`,
  alreadyEnded: (label: string, status: string, how: string, leftovers: boolean) => `${label} was already ${status} (${how})${leftovers ? '; killed the processes it left running' : ''}.`,
  notStopped: (label: string) => `${label} still has live processes after the SIGKILL request.`,
  noIds: 'Provide at least one terminal id.',
  readOnlyInput: 'Read-only subagents cannot send input to a session.',
  readOnlyTool: (tool: string) => `Read-only subagents cannot use ${tool}.`,
} as const;

export const AUTOMATION_TEXT = {
  badInterval: (value: string) => `Unrecognized interval "${value}". Use a duration like "30m", "2h", or "1h30m".`,
  intervalRange: (min: string, max: string) => `Interval must be between ${min} and ${max}.`,
  none: 'No active automations.',
  noIds: 'Provide at least one automation id.',
  unknown: (ids: readonly string[], active: readonly string[]) => `Unknown automation id(s): ${ids.join(', ')}. Active: ${active.join(', ') || 'none'}.`,
  deleted: (id: string, title: string) => `Deleted ${id} "${title}".`,
} as const;

export const WORKFLOW_TEXT = {
  closing: 'Aux is closing: the workflow was not started.',
  stopped: 'The workflow was stopped.',
  noFirstResponse: (seconds: number) => `No first response within ${seconds} s.`,
  needsUser: 'It stopped to ask the user something other than an approval, which an agent in a workflow cannot do.',
  approvalUnanswered: 'It needed an approval, and the answer did not reach it.',
  ended: 'The workflow ended before this was answered.',
  endedAs: (status: string) => `It ended ${status}.`,
} as const;

export const SUBAGENT_TEXT = {
  /** The parent's answer to a child's open approval (12.5), once the user decided. */
  approvalAnswered: (allowed: boolean, requestId: string, taskId: string) =>
    `User ${allowed ? 'allowed' : 'denied'} request ${requestId} for subagent ${taskId}. Use subagent_wait for its result.`,
  /** The answers to a child's question (12.5) went down to it: this agent's own, or the user's. */
  questionAnswered: (own: boolean, requestId: string, taskId: string) =>
    `${own ? 'Your answers' : 'The user\'s answers'} to request ${requestId} went to subagent ${taskId}. Use subagent_wait for its result.`,
  /** The card for a child's question went: the child no longer waits on it. */
  /** A card asking for a child whose call ended with a restart: taken down, and the parent told again (12.5). */
  cardRestarted: 'Aux restarted while this was asked, and the call that asked it ended. You are told of the request again.',
  questionGone: (taskId: string) => `Subagent ${taskId} no longer waits on this question: it was answered in its own chat, or it stopped. Use subagent_wait for its result.`,
} as const;
