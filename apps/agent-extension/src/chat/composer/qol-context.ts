// Shared context connecting ChatPage's QoL overlays (Context Inspector daemon queries,
// /btw & passage side chat, Read-Aloud playback, jump-back citation scroll, shortcut sheet,
// and send-and-jump-to-next) with Composer, ContextMeter, and Run without modifying ChatFrame.
import {createContext, useContext} from 'react';
import type {Daemon} from '../../platform/daemon.ts';

export type SideChatSeed = {
  passage?: string;
  question?: string;
  parentSummary?: string;
  turnKey?: string;
  autoSend?: boolean;
};

export type ReadAloudRequest = {
  text: string;
  fromWordIndex?: number;
  turnKey?: string;
  runKey?: string;
  title?: string;
};

export type ReadAloudState = {
  runKey?: string;
  turnKey?: string;
  isLoading: boolean;
  isPlaying: boolean;
  rate: number;
  togglePlay(): void;
  cycleSpeed(step?: 1 | -1): void;
  stop(): void;
};

export type ChatQoLServices = {
  daemon?: Daemon;
  accountId?: number;
  openSettings?: (path: string) => void;
  openSideChat?: (seed: SideChatSeed) => void;
  readAloud?: (request: ReadAloudRequest) => void;
  readAloudState?: ReadAloudState;
  jumpToTurn?: (turnKey: string, excerpt?: string) => void;
  jumpToNextChat?: () => void;
  openShortcuts?: () => void;
  notify?: (kind: 'warning' | 'success' | 'error', title: string) => void;
};

export const ChatQoLContext = createContext<ChatQoLServices>({});

export const useChatQoL = () => useContext(ChatQoLContext);
