import path from 'node:path';

export type PopoverAction = {id: 'approve' | 'deny' | 'answer' | 'review'; label: string; primary?: true};
export interface Popover {id: string; kind: 'permission-approval' | 'ask-user-question' | 'draft-approval'; title: string; body: string; actions: PopoverAction[]}
type Scope = {type?: string; path?: string; mode?: string; tool?: string; action?: string; url?: string};
type Waiting = {kind?: string; toolCallId?: string; request?: {scope?: Scope; questions?: {question?: string}[]; artifactType?: string; title?: string; message?: string} | null;
  response?: unknown; error?: unknown};

/** The request in short (12.5): "Read <file>", "Write <file>", "Run <tool>", "<Action> <address or browser>", else "Access <address>". */
export function requestInShort(scope: Scope | undefined): string {
  if (scope?.type === 'file') return `${scope.mode === 'read' ? 'Read' : 'Write'} ${path.basename(scope.path ?? '')}`;
  if (scope?.type === 'tool') return `Run ${scope.tool ?? ''}`;
  if (scope?.type === 'browser') return `${(scope.action ?? '').charAt(0).toUpperCase()}${(scope.action ?? '').slice(1)} ${scope.url || 'browser'}`;
  return `Access ${scope?.url ?? ''}`;
}

/** The chat's popover, or undefined when it has none. */
export function chatPopover(chat: {status?: string; title?: string | null; suspension?: Waiting | null}): Popover | undefined {
  const waiting = chat.suspension;
  if (chat.status !== 'suspended' || !waiting?.toolCallId || waiting.response !== undefined || waiting.error !== undefined) return undefined;
  const id = waiting.toolCallId, request = waiting.request ?? {};
  if (waiting.kind === 'approval') return {id, kind: 'permission-approval', title: 'Allow Aux to do this action?', body: requestInShort(request.scope),
    actions: [{id: 'approve', label: 'Approve', primary: true}, {id: 'deny', label: 'Deny'}]};
  if (waiting.kind === 'ask-user-question') return {id, kind: 'ask-user-question', title: chat.title?.trim() || 'Aux needs your answer',
    body: request.questions?.[0]?.question?.trim() || 'A task is waiting for your response.', actions: [{id: 'answer', label: 'Answer', primary: true}]};
  // A draft or screenshot confirmation gets the review popover. None of Aux's own tools raise one yet.
  if (waiting.kind === 'action-confirmation' && (request.artifactType === 'draft' || request.artifactType === 'screenshot'))
    return {id, kind: 'draft-approval', title: request.title?.trim() || (request.artifactType === 'screenshot' ? 'Review action' : 'Review draft'),
      body: request.message?.trim() || 'A task is waiting for your review.', actions: [{id: 'review', label: 'Review', primary: true}]};
  return undefined;
}
