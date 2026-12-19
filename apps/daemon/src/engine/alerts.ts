import {requestInShort} from './popover.ts';

type Chat = {id: string; title?: string | null; ephemeral?: boolean; archivedAt?: unknown; updatedAt?: unknown; readAt?: unknown; trigger?: {type?: string; workflowRunId?: string} | null;
  browserBinding?: {profileId?: string; browserMode?: string; windowId?: number} | null};
type Suspension = {id?: string; kind?: string; toolCallId?: string; request?: unknown};
type Message = {role?: string; stopReason?: string; content?: unknown; timestamp?: unknown};
type Preferences = {needsAttention?: boolean; taskCompletions?: boolean; routineCompletions?: boolean};
type Policy = {isRoutine: boolean; enabled: boolean};
type Cue = {title: string; message: string; contextMessage?: string; clickPath: string; type: 'basic'; requireInteraction: true; sound?: string};
export type Push = {suspension(accountId: number, chat: Chat, request: Suspension): unknown;
  completion(accountId: number, chat: Chat, verdict: {message: Message | undefined; run: {id?: unknown} | undefined; skipped: string | null; policy: Policy; preferences: Preferences}): unknown};

export type AlertDeps = {
  chat(accountId: number, chatId: string): Chat | undefined;
  preferences(accountId: number): Preferences;
  /** The completionSound setting: on or off, and the account's custom sound when one is set. */
  sound(accountId: number): {enabled: boolean; custom: {mimeType: string; data: string} | null};
  /** A browser extension connected for the account. */
  connected(accountId: number): boolean;
  /** Some reported surface shows the chat, visible and engaged. */
  foreground(accountId: number, chatId: string): boolean;
  /** The chat store's attention gate: whether this change notifies. */
  attentionCue(accountId: number, chatId: string, kind: 'input' | 'completion', detail?: unknown): boolean;
  routinePolicy(accountId: number, chat: Chat, preferences: Preferences): Promise<Policy> | Policy;
  command(method: string, params: object, route: {accountId: number; profileId: string; browserMode: string; windowId?: number}): Promise<unknown>;
  /** The profile's current window, as the CLI finds it; undefined when it has none (or several the browser can't choose from). */
  currentWindow?(accountId: number, profileId: string): Promise<number | undefined>;
  /** Keeps a cue no window could show in the inbox, as a shown one is kept. */
  record?(accountId: number, chat: Chat, cue: Cue): unknown;
  markRead(accountId: number, chatId: string): unknown;
  push?: Push | undefined;
  log(message: string): void;
};

export const clickPath = (accountId: number, chatId: string) => `/u/${accountId}/tasks/${encodeURIComponent(chatId)}`;
/** The browser's refusal of a route whose window is gone: a chat keeps the window of the launch that made it. */
export const WINDOW_GONE = 'The original browser task profile or window changed.';
const unread = (chat: Chat) => chat.updatedAt != null && (chat.readAt == null || new Date(chat.readAt as string).getTime() < new Date(chat.updatedAt as string).getTime());
const second = (value: unknown) => {
  const at = value == null ? NaN : typeof value === 'number' ? (value > 1e12 ? value : value * 1000) : new Date(value as string).getTime();
  return Number.isFinite(at) ? Math.floor(at / 1000) : undefined;
};
const unreadAfterRun = (chat: Chat, message: Message & {timestamp?: unknown}) => {
  if (unread(chat)) return true;
  const read = second(chat.readAt), updated = second(chat.updatedAt), final = second(message.timestamp);
  return read !== undefined && read === updated && final !== undefined && final >= read;
};

/** The final message's text without markdown (1.2), as the alert shows it. */
export function stripMarkdown(text: string) {
  return text.replace(/\r\n?/g, '\n')
    .replace(/```[^\n]*\n([\s\S]*?)```/g, '$1').replace(/`([^`]*)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/^\s*\[[^\]]+\]:\s*\S.*$/gm, '')
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '').replace(/^[ \t]*>[ \t]?/gm, '').replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/gm, '').replace(/^[ \t]*\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)*\|?[ \t]*$/gm, '')
    .replace(/(\*\*|__)(.+?)\1/g, '$2').replace(/(\*|_)(.+?)\1/g, '$2').replace(/~~(.+?)~~/g, '$1')
    .replace(/<br\s*\/?>|<\/(?:p|div|li|h[1-6])>/gi, '\n').replace(/<[^>]+>/g, '')
    .replace(/\n{3,}/g, '\n\n').trim();
}
const textOf = (message: Message | undefined) => typeof message?.content === 'string' ? message.content
  : Array.isArray(message?.content) ? (message.content as {type?: string; text?: string}[]).filter(part => part.type === 'text').map(part => part.text ?? '').join('') : '';

export function createAlerts(deps: AlertDeps) {
  const skipped = (chatId: string, why: string) => deps.log(`[TaskCompletionNotification] session=${chatId} skipped: ${why}`);

  async function deliver(accountId: number, chat: Chat, cue: Cue): Promise<'sound-only' | 'sending' | 'inbox'> {
    const binding = chat.browserBinding, route = {accountId, profileId: binding?.profileId ?? '', browserMode: binding?.browserMode ?? 'default', ...Number.isInteger(binding?.windowId) ? {windowId: binding!.windowId} : {}};
    const setting = deps.sound(accountId), sound = setting.enabled ? cue.sound : undefined, custom = sound && setting.custom ? {customSound: setting.custom} : {};
    /** The command on the chat's route, or on the profile's current window when the browser says the chat's profile or
     * window changed; false when neither can show it (the cue is then kept in the inbox, never a failed hook). */
    const gone = (error: unknown) => error instanceof Error && error.message === WINDOW_GONE;
    const send = async (method: string, params: object): Promise<boolean> => {
      try {
        await deps.command(method, params, route);
        return true;
      } catch (error) {
        if (!gone(error)) throw error;
      }
      const windowId = await deps.currentWindow?.(accountId, route.profileId).catch(() => undefined), was = route.windowId === undefined ? 'its profile' : `window ${route.windowId}`;
      if (windowId === undefined || windowId === route.windowId) {
        deps.log(`[AttentionCue] session=${chat.id} ${was} is gone; the profile has no other window`);
        return false;
      }
      try {
        await deps.command(method, params, {...route, windowId});
      } catch (error) {
        if (!gone(error)) throw error;
        deps.log(`[AttentionCue] session=${chat.id} ${was} is gone; window ${windowId} refused too`);
        return false;
      }
      deps.log(`[AttentionCue] session=${chat.id} ${was} is gone; sent to window ${windowId}`);
      return true;
    };
    if (deps.foreground(accountId, chat.id)) {
      if (sound) await send('Aux.playNotificationSound', {sound, ...custom});
      return 'sound-only';
    }
    const {sound: _asked, ...rest} = cue;
    if (await send('Aux.showNotification', cue.sound && !setting.enabled ? {...rest, silent: true} : {...rest, ...sound ? {sound} : {}, ...custom})) return 'sending';
    await Promise.resolve(deps.record?.(accountId, chat, cue)).catch(error => deps.log(`[AttentionCue] session=${chat.id} not kept in the inbox: ${error instanceof Error ? error.message : String(error)}`));
    return 'inbox';
  }

  /** 1.1: a chat raised a suspension. A sub-agent's approval is its parent's to tell (subagents.ts); a swarm member's is the
   * person's, who answers it in the member's chat (swarm.md), so it alerts as their own chat's does. */
  async function suspension(accountId: number, chatId: string, request: Suspension) {
    const tag = 'SessionSuspensionNotification', chat = deps.chat(accountId, chatId);
    if (!chat || (chat.trigger?.type === 'subagent' && !chat.trigger.workflowRunId?.startsWith('swarm:'))) return;
    const kind = request.kind ?? '', say = (reason: string) => deps.log(`[${tag}] session=${chatId} kind=${kind} skipped: ${reason}`);
    if (chat.ephemeral) return say('ephemeral');
    if (deps.preferences(accountId).needsAttention === false) return say('setting-off');
    deps.push?.suspension(accountId, chat, request);
    if (!deps.connected(accountId)) return say('bridge-disconnected');
    if (kind === 'approval' && deps.foreground(accountId, chatId)) return say('session-visible');
    if (!deps.attentionCue(accountId, chatId, 'input', request)) return say('gate');
    const answer = await deliver(accountId, chat, {...cueOf(request), contextMessage: chat.title?.trim() || 'Untitled task', clickPath: clickPath(accountId, chatId), type: 'basic', requireInteraction: true});
    deps.log(`[${tag}] session=${chatId} kind=${kind} ${answer}`);
  }
  const cueOf = (request: Suspension): {title: string; message: string; sound?: string} => {
    const asked = (request.request ?? {}) as {scope?: Parameters<typeof requestInShort>[0]; questions?: {question?: string}[]; title?: string; message?: string; artifactType?: string};
    if (request.kind === 'approval') return {title: 'Allow Aux to do this action?', message: requestInShort(asked.scope)};
    if (request.kind === 'ask-user-question') return {title: 'Aux needs your answer', message: asked.questions?.[0]?.question?.trim() || 'A task is waiting for your response.', sound: 'notification'};
    const draft = typeof asked.artifactType === 'string' && asked.artifactType.endsWith('-draft') && !asked.artifactType.includes('screenshot');
    return {title: asked.title?.trim() || (draft ? 'Review draft' : 'Review action'), message: asked.message?.trim() || 'A task is waiting for your confirmation.', sound: 'notification'};
  };

  /** 1.2: a run of a person's chat (or a standalone routine's) finished with `message`. */
  async function completion(accountId: number, chatId: string, {message, run}: {message: Message | undefined; run?: {id?: unknown}}) {
    const chat = deps.chat(accountId, chatId);
    if (!chat || !['user', 'standalone-routine'].includes(chat.trigger?.type ?? '')) return;
    const preferences = deps.preferences(accountId), policy = await deps.routinePolicy(accountId, chat, preferences);
    const verdict = chat.ephemeral ? 'ephemeral' : !message ? 'no-final-message' : message.stopReason === 'aborted' || message.stopReason === 'error' ? `stop-reason:${message.stopReason}`
      : !policy.enabled || (!policy.isRoutine && preferences.taskCompletions === false) ? 'setting-off' : !deps.connected(accountId) ? 'bridge-disconnected' : null;
    deps.push?.completion(accountId, chat, {message, run, skipped: verdict, policy, preferences});
    if (verdict || !message) return skipped(chatId, verdict ?? 'no-final-message');
    const front = deps.foreground(accountId, chatId);
    if (!front && !unreadAfterRun(chat, message)) return skipped(chatId, 'already-read');
    if (!deps.attentionCue(accountId, chatId, 'completion', run)) return skipped(chatId, 'gate');
    const answer = await deliver(accountId, chat, {title: chat.title?.trim() || 'Task completed', message: stripMarkdown(textOf(message)) || 'Task completed', clickPath: clickPath(accountId, chatId), type: 'basic', requireInteraction: true, sound: 'success'});
    deps.log(`[TaskCompletionNotification] session=${chatId} ${answer}`);
    if (answer === 'sound-only' && unread(deps.chat(accountId, chatId) ?? chat)) deps.markRead(accountId, chatId);
  }

  return {suspension, completion};
}
