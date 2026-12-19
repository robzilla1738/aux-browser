import {auxAddress} from '../platform/pages.ts';

export const WIDTH = 440;
export const LAUNCHER_WIDTH = 504;
export const LAUNCHER_FIELD_HEIGHT = 58;
const ONE_LINE = 92;
const WITH_ATTACHMENTS = 148;
const TALLEST_NEW_CHAT = 320;
export const CHAT_OPEN = 534;

/** The height to ask the host for. A new chat grows with its draft beyond one line, to at most 320; an open chat is always 534. */
export function heightFor(state: {hasChat: boolean; hasAttachments: boolean; inputHeight: number; oneLineHeight: number}): number {
  if (state.hasChat) return CHAT_OPEN;
  const base = state.hasAttachments ? WITH_ATTACHMENTS : ONE_LINE;
  return Math.min(TALLEST_NEW_CHAT, base + Math.ceil(Math.max(0, state.inputHeight - state.oneLineHeight)));
}

/** Losing focus hides the popup only on a new chat whose input is enabled, and never while a menu window or a system picker has the focus. */
export const hidesOnBlur = (state: {hasChat: boolean; isInputEnabled: boolean; hasMenuWindow: boolean; isPickerOpen: boolean}): boolean => !state.hasChat && state.isInputEnabled && !state.hasMenuWindow && !state.isPickerOpen;
export const BLUR_WAIT_MS = 150;

type Key = {key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; isComposing: boolean};
/** ⌘N or Ctrl+N starts a new session in an open chat; not during composition, nor with Alt or Shift held. */
export const isNewSessionKey = (event: Key, hasChat: boolean): boolean => hasChat && event.key.toLowerCase() === 'n' && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && !event.isComposing;

export const RECOVERY_KEY = 'aux.miniPopup.contextRecovery.v2';
const RECOVERY_WAIT_MS = 10_000;
/** A host call failed because the extension was reloaded under the page: the page reloads itself, once in ten seconds. */
export const isContextLost = (failure: unknown): boolean => /extension context invalidated/i.test(failure instanceof Error ? failure.message : String(failure));
export const mayRecover = (lastAt: string | null, now: number): boolean => !(Number(lastAt) > 0 && now - Number(lastAt) < RECOVERY_WAIT_MS);

export const chatAddress = (accountId: number, chatId: string): string => auxAddress(`/u/${accountId}/tasks/${chatId}/`);
export const draftScope = (accountId: number): string => `mini-popup-account:${accountId}:new`;
/** The launcher's typed text, kept beside the new chat's draft under the same account. */
export const launcherScope = (accountId: number): string => `mini-popup-account:${accountId}:launcher`;
