// The extension origin's `localStorage` keys a setting is kept under (shared/browser-settings.ts, the `pageStorage` kind): all
// the offscreen page reads or writes for the worker. Loaded on demand there to keep settings out of notification startup.
// browser-settings.ts checks the two agree.
export const CHAT_WIDTH_KEY = 'aux.chat.width.v2';
export const LEGACY_CHAT_WIDTH_KEY = 'aux.chat.width.v1';
export const CHAT_LINE_HEIGHT_KEY = 'aux.chat.lineHeight.v1';
export const TOOL_VISIBILITY_KEY = 'aux.chat.visibility-mode.v1';
export const TOOL_VISIBILITY_MODES = ['show-all', 'hide-successful', 'hide-all', 'zen'] as const;
export const MESSAGE_DETAILS = ['work', 'time', 'ttft', 'speed', 'tokens', 'cost', 'copy', 'readAloud', 'widget', 'pin', 'exclude', 'memory'] as const;
export type MessageDetail = typeof MESSAGE_DETAILS[number];
export const messageDetailKey = (detail: MessageDetail) => `aux.chat.details.${detail}.v1`;
export const CODE_WRAP_KEY = 'aux.code.wrap-lines.v1';
/** New Tab's hints at Home's head and foot and Chats' head (Settings › Appearance; newtab/hints.ts): "0" leaves them out. */
export const NEW_TAB_HINTS_KEY = 'aux.new-tab.hints.v1';
/** The terminal's look (Settings › Developers › Terminal; chat/code/terminal-settings.ts): each a text value from its list,
 * the first being what an absent or unknown one reads as. */
export const TERMINAL_FONT_KEY = 'aux.code.terminal.font.v1';
export const TERMINAL_FONT_SIZE_KEY = 'aux.code.terminal.font-size.v1';
export const TERMINAL_LINE_HEIGHT_KEY = 'aux.code.terminal.line-height.v1';
export const TERMINAL_CURSOR_KEY = 'aux.code.terminal.cursor.v1';
export const TERMINAL_CURSOR_BLINK_KEY = 'aux.code.terminal.cursor-blink.v1';
export const TERMINAL_FONTS = ['aux', 'openmono', 'sf-mono', 'menlo', 'monaco', 'courier'] as const;
export const TERMINAL_FONT_SIZES = ['12', '10', '11', '13', '14', '15', '16', '18', '20', '22', '24'] as const;
export const TERMINAL_LINE_HEIGHTS = ['1', '1.1', '1.2', '1.3', '1.4', '1.5', '1.6'] as const;
export const TERMINAL_CURSORS = ['bar', 'block', 'underline'] as const;

/** In v1, Narrow was the reading width now called Default. */
export function chatWidth(value: string | null, legacy: string | null) {
  if (value === 'default' || value === 'narrow' || value === 'wider') return value;
  return legacy === 'wider' ? 'wider' : 'default';
}

export const PAGE_STORAGE_KEYS: ReadonlySet<string> = new Set(['aux.new-tab.omnibox-mode.v2', 'aux.remember-permission-mode.v1', 'aux.chat-screen-reader.v1', CHAT_WIDTH_KEY, CHAT_LINE_HEIGHT_KEY, TOOL_VISIBILITY_KEY, ...MESSAGE_DETAILS.map(messageDetailKey), CODE_WRAP_KEY, NEW_TAB_HINTS_KEY,
  TERMINAL_FONT_KEY, TERMINAL_FONT_SIZE_KEY, TERMINAL_LINE_HEIGHT_KEY, TERMINAL_CURSOR_KEY, TERMINAL_CURSOR_BLINK_KEY]);
