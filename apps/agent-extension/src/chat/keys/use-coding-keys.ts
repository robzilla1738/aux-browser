// The coding shortcuts on a page (keymap.ts): one listener for the page however many chats it shows, which asks the chat in
// focus (else the page's own, not a side chat) for the action its keys name, and only when something there takes it.
// Keys with no Command, Ctrl or Alt (⇧Tab) are the message field's own: the composer handles them.
import {useEffect, type RefObject} from 'react';
import {offeredChatActions, runChatAction} from '../chat-actions.ts';
import type {Daemon} from '../../platform/daemon.ts';
import {actionFor, type Keymap} from './keymap.ts';
import {useKeymap} from './use-keymap.ts';

type Frame = {chatId: string | undefined; node: RefObject<HTMLElement | null>; isSide: boolean; keymap: Keymap};
const frames: Frame[] = [];

const isMac = () => /Mac/.test(navigator.platform);

function onKey(event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing || !(event.ctrlKey || event.altKey || event.metaKey)) return;
  const focused = document.activeElement;
  // The chat in focus, else the page's own chat that is on screen (the latest shown, should a page hold two for a moment).
  const shown = frames.filter(each => each.node.current?.isConnected);
  const frame = shown.find(each => focused && each.node.current?.contains(focused)) ?? shown.findLast(each => !each.isSide);
  if (!frame) return;
  const action = actionFor(frame.keymap, event, isMac());
  if (!action || !offeredChatActions(frame.chatId).has(action)) return;
  if (runChatAction({action, chatId: frame.chatId})) {
    event.preventDefault();
    event.stopPropagation();
  }
}

/** A chat's frame takes the coding shortcuts while it is shown. */
export function useCodingKeys(daemon: Daemon | undefined, chatId: string | undefined, node: RefObject<HTMLElement | null>, isSide: boolean): Keymap {
  const keymap = useKeymap(daemon);
  useEffect(() => {
    const frame: Frame = {chatId, node, isSide, keymap};
    if (!frames.length) window.addEventListener('keydown', onKey);
    frames.push(frame);
    return () => {
      frames.splice(frames.indexOf(frame), 1);
      if (!frames.length) window.removeEventListener('keydown', onKey);
    };
  }, [chatId, node, isSide, keymap]);
  return keymap;
}
