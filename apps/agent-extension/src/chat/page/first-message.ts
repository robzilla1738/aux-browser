import type {Chat} from '../session/store.ts';

export const FIRST_MESSAGE = 'aux-panel:first-message';

type Reply = {ok?: boolean; text?: string} | undefined;
export type FirstMessageDeps = {
  send(message: {type: string; op: 'save' | 'take' | 'put-back'; windowId: number; tabId?: number; text?: string}): Promise<Reply>;
  windowId(): Promise<number | undefined>;
  queue(sessionId: string, prompt: string): Promise<unknown>;
};

/** Sends the composer's text once the chat can send it: at once, or at the first change that allows it. */
export function sendWhenItCan(chat: Pick<Chat, 'typed' | 'canSend' | 'send' | 'composer' | 'models'>, text: string): void {
  chat.typed(text);
  if (chat.canSend()) return void chat.send(false);
  const stops: (() => void)[] = [];
  const check = () => {
    if (!chat.canSend()) return;
    stops.forEach(stop => stop());
    void chat.send(false);
  };
  stops.push(chat.composer.subscribe(check), chat.models.subscribe(check));
}

export function firstMessages(deps: FirstMessageDeps) {
  // One take at a time in this page, so the first finds the message and the next finds nothing.
  let turn: Promise<unknown> = Promise.resolve();
  return {
    /** Enter in the field: true once the worker keeps it. */
    async save(text: string, tabId?: number): Promise<boolean> {
      // A take on the first ready frame must wait for Enter, even while
      // the panel is still resolving its window.
      const saved = turn.then(async () => {
        const windowId = await deps.windowId();
        return windowId !== undefined && (await deps.send({type: FIRST_MESSAGE, op: 'save', text, windowId, ...(tabId === undefined ? {} : {tabId})}))?.ok === true;
      }).catch(() => false);
      turn = saved;
      return saved;
    },
    /** With the agent ready: the message, if this window has one, goes to the open chat's queue or the new chat's composer. */
    deliver(chat: Parameters<typeof sendWhenItCan>[0], sessionId: string | undefined, tabId?: number, current = () => true): Promise<unknown> {
      const work = async () => {
        const windowId = await deps.windowId();
        if (windowId === undefined || !current()) return;
        const destination = {type: FIRST_MESSAGE, windowId, ...(tabId === undefined ? {} : {tabId})};
        const {text} = (await deps.send({...destination, op: 'take'})) ?? {};
        if (!text) return;
        const putBack = () => deps.send({...destination, op: 'put-back', text});
        if (!current()) return putBack();
        if (sessionId === undefined) return sendWhenItCan(chat, text);
        // A queue that fails gives the message back for the next chance.
        await deps.queue(sessionId, text).catch(putBack);
      };
      turn = turn.then(work).catch(() => {});
      return turn;
    },
  };
}
