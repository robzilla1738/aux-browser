import type {MessageListener, Port, Sender} from './chrome.ts';

export type Message = Record<string, unknown> & {type: string};
export type Handler = (message: Message, sender: Sender) => unknown;

export type Router = {
  on(type: string, handler: Handler): void;
  onPort(name: string, accept: (port: Port) => void): void;
  /** For chrome.runtime.onMessage and onMessageExternal. */
  listener: MessageListener;
  /** For chrome.runtime.onConnect. */
  connect(port: Port): void;
  types(): string[];
};

export const messageOf = (failure: unknown) => (failure instanceof Error ? failure.message : String(failure));

/** `failed` shapes a thrown error into this family of messages' refusal ({ok: false, error} unless told otherwise). */
export function createRouter(failed: (error: string) => unknown = error => ({ok: false, error})): Router {
  const handlers = new Map<string, Handler>();
  const ports = new Map<string, (port: Port) => void>();
  return {
    on: (type, handler) => void handlers.set(type, handler),
    onPort: (name, accept) => void ports.set(name, accept),
    listener(message, sender, sendResponse) {
      const type = typeof message === 'object' && message !== null ? (message as {type?: unknown}).type : undefined;
      const handler = typeof type === 'string' ? handlers.get(type) : undefined;
      if (!handler) return false;
      Promise.resolve()
        .then(() => handler(message as Message, sender))
        .then(sendResponse, failure => sendResponse(failed(messageOf(failure))));
      return true;
    },
    connect: port => ports.get(port.name)?.(port),
    types: () => [...handlers.keys()],
  };
}
