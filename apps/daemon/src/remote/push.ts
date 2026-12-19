import {approvalStanding} from '../agent/approvals.ts';

type Chat = {id: string; title?: string | null; ephemeral?: boolean; latestRun?: {startedAt?: string | Date} | null; model?: {provider?: string} | null};
type Request = {id?: string; kind?: string; toolCallId?: string; request?: unknown};
type Verdict = {message?: {stopReason?: string} | undefined; run?: {id?: unknown} | undefined; skipped: string | null;
  policy?: {isRoutine?: boolean; enabled?: boolean}; preferences?: {taskCompletions?: boolean}};

export function createRemotePush({state, device, post, foreground, present, startActivity, unread, log = () => {}, remembered = 256}: {
  state(accountId: number): {enabled?: boolean; hostId?: string} | undefined;
  device(accountId: number): Promise<unknown>;
  post(accountId: number, body: object): Promise<unknown>;
  foreground(accountId: number, chatId: string): boolean;
  present(): Promise<boolean>;
  startActivity?(accountId: number, chat: {id: string; title?: string | null; provider?: string}, phase: 'waiting', startedAt?: number): Promise<void>;
  unread(accountId: number, chatId: string): boolean;
  log?: (message: string, fields: Record<string, unknown>) => void;
  remembered?: number;
}) {
  const sent = new Set<string>(), sending = new Set<string>();
  const remember = (key: string) => {
    sent.add(key);
    if (sent.size > remembered) sent.delete(sent.values().next().value!);
  };
  const report = (kind: string, error: unknown) => log('[RemoteControlPush] not sent', {kind, error: error instanceof Error ? error.message : String(error)});
  const send = async (accountId: number, notification: {kind: string; sessionId: string; title: string; suspension?: string; source?: 'chat' | 'routine';
    standing?: string; refused?: true}, key: string) => {
    const id = `${accountId}:${key}`;
    if (sent.has(id) || sending.has(id)) return false;
    sending.add(id);
    try {
      const {enabled, hostId} = state(accountId) ?? {};
      if (!enabled || !hostId) return false;
      await post(accountId, {hostId, localAccountId: accountId, device: await device(accountId), notification});
      remember(id);
      return true;
    } catch (error) {
      report(notification.kind, error);
      return false;
    } finally {
      sending.delete(id);
    }
  };
  const attempt = (kind: string, run: () => unknown) => {
    try {
      return run();
    } catch (error) {
      report(kind, error);
      return undefined;
    }
  };
  const title = (chat: Chat) => String(chat.title || '').slice(0, 200);
  /** The chat is in front of someone at the Mac: its phone alert would only repeat what they see. */
  const watched = async (viewing: boolean) => viewing && await present();
  const runStart = (chat: Chat) => {
    const at = chat.latestRun?.startedAt == null ? NaN : new Date(chat.latestRun.startedAt).getTime();
    return Number.isFinite(at) ? at : undefined;
  };
  return {
    /** A chat needing the person, past the alert's ephemeral and setting checks: an approval, a question or a confirmation. */
    suspension: (accountId: number, chat: Chat, request: Request) => attempt('input', () => {
      const viewing = foreground(accountId, chat.id);
      const kind = request.kind === 'approval' ? 'approval' : request.kind === 'ask-user-question' ? 'question' : 'confirmation';
      // An approval's alert offers the standing allow its card does, as its category (aux-cloud remote-push.ts).
      const card = kind === 'approval' ? approvalStanding(request.request) : {};
      return watched(viewing).then(async quiet => {
        if (quiet || !await send(accountId, {kind, sessionId: chat.id, suspension: request.id!, title: title(chat), ...card},
          `${chat.id}:${request.id ?? request.toolCallId}`)) return;
        await startActivity?.(accountId, {id: chat.id, title: title(chat), ...chat.model?.provider ? {provider: chat.model.provider} : {}}, 'waiting', runStart(chat));
      }).catch(error => report('input', error));
    }),
    /** A finished run with the Mac alert's verdict (`skipped`: null or why the Mac's alert won't go). A stopped run never
     * alerts; a failed one does, which the Mac's alert doesn't. */
    completion: (accountId: number, chat: Chat, {message, run, skipped, policy, preferences}: Verdict) => attempt('completion', () => {
      if (!message || chat.ephemeral) return;
      const failed = message.stopReason === 'error';
      if (!failed && skipped !== null && skipped !== 'bridge-disconnected') return;
      if (!policy?.enabled || (!policy.isRoutine && !preferences?.taskCompletions)) return;
      const viewing = foreground(accountId, chat.id);
      if (!failed && !viewing && !unread(accountId, chat.id)) return;
      // The source lets each phone leave routines' results out (aux-cloud remote-push.ts, its preferences).
      return watched(viewing).then(quiet => quiet ? undefined : send(accountId, {kind: failed ? 'failed' : 'done', sessionId: chat.id, title: title(chat),
        source: policy.isRoutine ? 'routine' : 'chat'}, `${chat.id}:run:${run?.id ?? Date.now()}`)).catch(error => report('completion', error));
    }),
  };
}
