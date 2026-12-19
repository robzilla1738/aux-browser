// Pin across compaction and Exclude from context, under a sent message and a finished run (sessions.setMessageControl):
// what the row shows of either, and the buttons that set it.
import {EyeOff, Pin} from 'lucide-react';
import {useContext, useSyncExternalStore} from 'react';
import {McpAppChat} from '../mcp/mcp-context.ts';
import {matchedMessageControlKey, messageControlKey, messageControlsOf, messageControlStatus} from '../session/store.ts';
import {t} from '../../strings/t.ts';

type Message = {key?: string; role: 'user' | 'assistant'; timestamp: number};
const NO_SESSION = () => undefined;
const UNWATCHED = () => () => {};

/** The row's control, and how to change it; undefined where the chat can't set one (a read-only transcript, a new chat). */
export function useMessageControl(message: Message) {
  const chat = useContext(McpAppChat);
  const session = useSyncExternalStore(chat?.session?.subscribe ?? UNWATCHED, chat?.session?.get ?? NO_SESSION);
  if (!chat?.setMessageControl || !session?.id) return undefined;
  const controls = messageControlsOf(session.toolState);
  const status = messageControlStatus(controls, message);
  const messageKey = matchedMessageControlKey(controls, message) ?? messageControlKey(message)!;
  return {
    status,
    setPinned: (pinned: boolean) => void chat.setMessageControl({messageKey, timestamp: message.timestamp, pinned}),
    setExcluded: (excluded: boolean) => void chat.setMessageControl({messageKey, timestamp: message.timestamp, excluded}),
  };
}

export type MessageControlState = ReturnType<typeof useMessageControl>;

/** The two buttons in a row's actions. */
export function MessageControlButtons({control, pin = true, exclude = true}: {control: NonNullable<MessageControlState>; pin?: boolean; exclude?: boolean}) {
  const isPinned = control.status === 'pinned', isExcluded = control.status === 'excluded';
  return (
    <>
      {pin && <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs chat-control" data-control="pin" aria-pressed={isPinned}
        aria-label={isPinned ? t('Unpin') : t('Pin across compaction')} title={isPinned ? t('Unpin') : t('Pin across compaction')} onClick={() => control.setPinned(!isPinned)}>
        <Pin size={14} strokeWidth={1.75} aria-hidden />
      </button>}
      {exclude && <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs chat-control" data-control="exclude" aria-pressed={isExcluded}
        aria-label={isExcluded ? t('Include in context') : t('Exclude from context')} title={isExcluded ? t('Include in context') : t('Exclude from context')} onClick={() => control.setExcluded(!isExcluded)}>
        <EyeOff size={14} strokeWidth={1.75} aria-hidden />
      </button>}
    </>
  );
}

/** What stays in view on a row left out of the context, whether or not its actions show: the note, with the way to bring
 * it back. A pinned row is marked by its hairline alone (chat.css). */
export function MessageControlNote({control}: {control: MessageControlState}) {
  if (control?.status !== 'excluded') return null;
  return (
    <p className="chat-control-note" data-control="excluded">
      <EyeOff size={12} strokeWidth={1.75} aria-hidden />
      {t('Excluded from context')}
      <button type="button" className="chat-control-note__action" onClick={() => control.setExcluded(false)}>{t('Include')}</button>
    </p>
  );
}
