import type {Attachment, MetadataMessage, UserMessage} from '../messages.ts';
import type {AvailableModel} from './models.ts';
import {t} from '../../strings/t.ts';
import {keepWrittenWorkspaceMentions} from './pills.ts';

export type ChatReadiness = {kind: 'new'} | {kind: 'open'; haveModelsLoaded: boolean; hasChatModel: boolean};

/** `hasNoModel`: the rule in no-model.ts, as the composer's page read it. `isSending`: a message is on its way (a new chat being
 * created, or an open chat's message the daemon has not yet taken), so the same text is not sent twice. */
export type SendInputs = {isDisabled: boolean; isUploading: boolean; isSending: boolean; text: string; attachments: readonly Attachment[]; chat: ChatReadiness; hasNoModel?: boolean};

/** Send is enabled when every condition of 8.1 holds. A tab alone is context, not something to send. With no model to
 * answer, a new chat's included, nothing is sent: the frame says to connect a provider and opens Models. */
export function canSend({isDisabled, isUploading, isSending, text, attachments, chat, hasNoModel = false}: SendInputs): boolean {
  if (isDisabled || isUploading || isSending || hasNoModel) return false;
  if (!text.trim() && !attachments.some(attachment => attachment.type !== 'tab')) return false;
  return chat.kind === 'new' || (chat.haveModelsLoaded && chat.hasChatModel);
}

export type ReturnPress = {shiftKey: boolean; isComposing: boolean; isMenuOpen: boolean; canSend: boolean};

/** What Return does in the input (8.2). */
export function returnIntent(press: ReturnPress): 'choose-from-menu' | 'new-line' | 'submit' | 'nothing' {
  if (press.isComposing) return 'nothing';
  if (press.isMenuOpen) return 'choose-from-menu';
  if (press.shiftKey) return 'new-line';
  return press.canSend ? 'submit' : 'nothing';
}

export type ChatState = 'new' | 'idle' | 'interrupted' | 'running';
export type Delivery = 'create' | 'prompt' | 'steer-interrupting' | 'steer' | 'queue';
export type WhileRunning = 'steer' | 'queue';

/** How a message reaches the agent, by the chat's state (8.3, step 4). ⌘Return is the other of the user's two choices. */
export function delivery(state: ChatState, preference: WhileRunning, isCommandReturn: boolean): Delivery {
  if (state === 'new') return 'create';
  if (state === 'idle') return 'prompt';
  if (state === 'interrupted') return 'steer-interrupting';
  return (preference === 'steer') !== isCommandReturn ? 'steer' : 'queue';
}

/** The words on the send button's tooltip while a run is going: one for Return and one for ⌘Return, or one alone when both would read the same. */
export function runningSendWords(preference: WhileRunning, cli?: AvailableModel['steering']): {return: string; commandReturn: string | undefined} {
  const steer = cli === 'restart' ? t('Restart with this') : cli === 'queue' ? t('Queue') : t('Steer');
  const [first, second] = preference === 'steer' ? [steer, t('Queue')] : [t('Queue'), steer];
  return {return: first, commandReturn: first === second ? undefined : second};
}

/** An interrupted chat with messages still queued asks before sending (8.3, step 2). */
export const asksAboutQueue = (state: ChatState, queuedCount: number): boolean => state === 'interrupted' && queuedCount > 0;

/** In a chat that offers it, `!` and then text is a shell command for the page to run, not a message (8.3, step 1). */
export function shellCommand(text: string, offersShell: boolean): string | undefined {
  const command = offersShell && text.startsWith('!') ? text.slice(1).trim() : '';
  return command || undefined;
}

/** A message as it is sent: with attachments, an attachments entry one millisecond before it (5). */
export function entriesToSend(text: string, attachments: readonly Attachment[], now: number): (MetadataMessage | UserMessage)[] {
  // A message with attachments and no text is sent with empty text.
  const content = text.trim();
  const message: UserMessage = {role: 'user', content, timestamp: now};
  const sent = keepWrittenWorkspaceMentions(attachments, text);
  return sent.length ? [{role: 'user-message-metadata', attachments: sent, timestamp: now - 1}, message] : [message];
}

/** What stays in the field once a message has landed: nothing of what was sent, and whatever was typed while it was on
 * its way (a new chat's first message waits for the daemon to make the chat). */
export function leftAfterSend(sent: string, now: string): string {
  if (now === sent) return '';
  return now.startsWith(sent) ? now.slice(sent.length).trimStart() : now;
}
