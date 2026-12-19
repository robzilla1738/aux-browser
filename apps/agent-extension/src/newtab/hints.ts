// New Tab's hints, New chat at Home's head, Chats at its foot and the way back at Chats' head (view/Sections.tsx): shown
// unless Settings › Appearance › New Tab hints is off. The choice is kept in the page's storage, read as New Tab first
// draws, and followed live by every open New Tab. A swipe or scroll reaches both sections either way.
import {NEW_TAB_HINTS_KEY} from '../../../shared/page-storage-keys.ts';
import {setStored, useStored} from '../chat/code/stored.ts';

export const useNewTabHints = (): boolean => useStored(NEW_TAB_HINTS_KEY, '1') !== '0';
export const setNewTabHints = (isShown: boolean) => setStored(NEW_TAB_HINTS_KEY, isShown ? '1' : '0');
