import {createContext} from 'react';

/** What a visual needs from the page around the chat; absent where the page shows no visuals' pictures or links. */
export type VisualHost = {
  /** One of a chat's files as the daemon serves it, with the preview limits the visual asks for. */
  readFile?(chatId: string, path: string, limits: Record<string, string>, signal?: AbortSignal): Promise<Response>;
  /** Opens an address in a new tab beside the current one. */
  openLink?(url: string): void;
};
export const VisualHostContext = createContext<VisualHost>({});
/** The chat the visual is in, which its pictures are read from. */
export const VisualChatContext = createContext<string | undefined>(undefined);
