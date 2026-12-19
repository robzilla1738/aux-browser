// The chat's reading measure, kept in the page's storage and followed live by every chat (Settings › Appearance):
// how wide its column is, and how far apart the lines of a reply stand.
import {CHAT_LINE_HEIGHT_KEY, CHAT_WIDTH_KEY, LEGACY_CHAT_WIDTH_KEY, chatWidth} from '../../../../shared/page-storage-keys.ts';
import {setStored, useStored} from '../code/stored.ts';

export type ChatWidth = ReturnType<typeof chatWidth>;

export function useChatWidth(): ChatWidth {
  return chatWidth(useStored(CHAT_WIDTH_KEY, null), useStored(LEGACY_CHAT_WIDTH_KEY, null));
}

export const setChatWidth = (width: ChatWidth) => {
  setStored(LEGACY_CHAT_WIDTH_KEY, null);
  setStored(CHAT_WIDTH_KEY, width);
};

export type ChatLineHeight = 'compact' | 'default' | 'relaxed';
/** A reply's line height for each choice, as a multiple of its type size. */
export const CHAT_LINE_HEIGHTS: Readonly<Record<ChatLineHeight, number>> = {compact: 1.45, default: 1.6, relaxed: 1.8};

export function useChatLineHeight(): ChatLineHeight {
  const value = useStored(CHAT_LINE_HEIGHT_KEY, null);
  return value === 'compact' || value === 'relaxed' ? value : 'default';
}

export const setChatLineHeight = (lineHeight: ChatLineHeight) => setStored(CHAT_LINE_HEIGHT_KEY, lineHeight === 'default' ? null : lineHeight);
