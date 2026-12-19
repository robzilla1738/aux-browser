import {COALESCE_MS, registerSocketHeartbeat, sendOrDrop, withoutSystemPrompt} from '../server/event-socket.ts';
import {chats} from '../namespaces/chat-stores.ts';
import type {SocketRoute} from './index.ts';

type Store = {get(accountId: number, sessionId: string): Record<string, unknown> | undefined};

export const sessionSocket: SocketRoute = async (socket, {params, accountId, chatSpace}, daemon, services) => {
  const bare = (session: unknown) => withoutSystemPrompt({session: chatSpace ? chatSpace.present(session) : session}).session;
  const sessionId = params.sessionId!, bindings = await services.bindings();
  // A socket that closed while the bindings loaded has had its close event: nothing may be left listening for it.
  if (socket.readyState !== socket.OPEN) return;
  const store: Store = chats(daemon, bindings), session = store.get(accountId, sessionId);
  if (!session) {
    sendOrDrop(socket, {op: 'error', message: `Session not found: ${sessionId}`});
    socket.close(1008, 'Session not found');
    return;
  }
  sendOrDrop(socket, {op: 'snapshot', session: bare(session)});
  let timer: NodeJS.Timeout | undefined, latest: unknown;
  const off = daemon.bus.on('session:updated', ({data}: {data?: {accountId?: number; sessionId?: string; session?: {id?: string}}}) => {
    if (data?.accountId !== accountId || (data.sessionId ?? data.session?.id) !== sessionId) return;
    // The first change arms the timer; later ones within it replace what will be sent.
    latest = data.session ?? store.get(accountId, sessionId);
    timer ??= setTimeout(() => {
      timer = undefined;
      sendOrDrop(socket, {op: 'update', session: bare(latest)});
    }, COALESCE_MS);
  });
  const deleted = daemon.bus.on('session:deleted', ({data}) => {
    if (data.accountId !== accountId || data.sessionId !== sessionId) return;
    clearTimeout(timer);
    sendOrDrop(socket, {op: 'error', code: 'NOT_FOUND', message: `Session not found: ${sessionId}`});
    socket.close(1008, 'Session not found');
  });
  const stopPing = registerSocketHeartbeat(socket);
  socket.on('close', () => {
    off();
    deleted();
    stopPing();
    clearTimeout(timer);
  });
};
