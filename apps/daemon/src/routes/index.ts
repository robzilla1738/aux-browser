import type {Context} from 'hono';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import type {WebSocket} from 'ws';
import type {Env} from '../server/app.ts';
import type {SocketRequest} from '../server/sockets.ts';

/** What a handler may use beyond the request: Aux's bindings (the stores, settings, schemas), made with the first that asks. */
export interface RouteServices {
  bindings(): Promise<Bindings>;
  /** Answers the request with a procedure, its input from the path's values (and `params` over them), the query and `body`,
   * as its own HTTP mount would. */
  procedure(path: string, c: Context<Env>, body?: Record<string, unknown>, params?: Record<string, string>): Promise<Response>;
}
export type RouteHandler = (c: Context<Env>, daemon: Daemon, services: RouteServices) => Response | Promise<Response>;
export interface PlainRoute {
  method: 'GET' | 'POST';
  path: string;
  load(): Promise<RouteHandler>;
}

/** A WebSocket route: the shell checks the upgrade (token, account) and hands over the open socket. */
export type SocketRoute = (socket: WebSocket, request: SocketRequest, daemon: Daemon, services: RouteServices) => void;

/** The contract's WebSocket routes served by their own modules, each loaded with its first socket. */
export const SOCKETS: readonly {path: string; load(): Promise<SocketRoute>}[] = [
  {path: '/ws/sessions/:sessionId', load: () => import('./session-socket.ts').then(module => module.sessionSocket)},
  {path: '/agents/chat/:sessionId', load: () => import('./agent-chat.ts').then(module => module.agentChatSocket)},
  {path: '/code/terminal/:sessionId', load: () => import('./terminal-socket.ts').then(module => module.terminalSocket)},
];

export const ROUTES: readonly PlainRoute[] = [
  // Add plain routes below this line, one each: {method: 'GET', path: '/x/:id', load: () => import('./x.ts').then(module => module.getX)},
  {method: 'GET', path: '/session/for-chrome/recents', load: () => import('./chats.ts').then(module => module.recents)},
  {method: 'GET', path: '/session/for-chrome/search', load: () => import('./chats.ts').then(module => module.search)},
  {method: 'GET', path: '/session/for-chrome/chats', load: () => import('./chats.ts').then(module => module.chatsFeed)},
  {method: 'GET', path: '/session/for-chrome/library', load: () => import('./chats.ts').then(module => module.library)},
  {method: 'GET', path: '/session/for-chrome/projects', load: () => import('./chats.ts').then(module => module.projects)},
  {method: 'GET', path: '/session/for-chrome/:sessionId/state', load: () => import('./chats.ts').then(module => module.state)},
  {method: 'POST', path: '/session/for-chrome/:sessionId/rename', load: () => import('./chats.ts').then(module => module.rename)},
  {method: 'POST', path: '/session/for-chrome/:sessionId/archive', load: () => import('./chats.ts').then(module => module.archive)},
  {method: 'POST', path: '/session/for-chrome/:sessionId/unarchive', load: () => import('./chats.ts').then(module => module.unarchive)},
  {method: 'POST', path: '/session/for-chrome/:sessionId/delete', load: () => import('./chats.ts').then(module => module.remove)},
  {method: 'POST', path: '/session/for-chrome/:sessionId/mark-read', load: () => import('./chats.ts').then(module => module.markRead)},
  {method: 'POST', path: '/session/for-chrome/:sessionId/pin', load: () => import('./chats.ts').then(module => module.pin)},
  {method: 'POST', path: '/session/for-chrome/:sessionId/unpin', load: () => import('./chats.ts').then(module => module.unpin)},
  {method: 'POST', path: '/session/for-chrome/:sessionId/move-to-project', load: () => import('./chats.ts').then(module => module.moveToProject)},
  {method: 'POST', path: '/session/for-chrome/mark-all-read', load: () => import('./chats.ts').then(module => module.markAllRead)},
  {method: 'GET', path: '/session/recents', load: () => import('./chats.ts').then(module => module.sessionRecents)},
  {method: 'GET', path: '/session/search', load: () => import('./chats.ts').then(module => module.sessionSearch)},
  {method: 'GET', path: '/sessions/:sessionId/files', load: () => import('./chats.ts').then(module => module.sessionFiles)},
  {method: 'GET', path: '/session/for-chrome/search-chats', load: () => import('./chats.ts').then(module => module.searchChats)},
  {method: 'GET', path: '/project/:projectId/file-preview', load: () => import('./previews.ts').then(module => module.projectFilePreview)},
  {method: 'GET', path: '/session/:sessionId/artifact-preview', load: () => import('./previews.ts').then(module => module.artifactPreview)},
  {method: 'GET', path: '/mcp/oauth/callback', load: () => import('./mcp-oauth.ts').then(module => module.callback)},
  {method: 'GET', path: '/auth/access-token', load: () => import('./auth.ts').then(module => module.accessToken)},
  {method: 'POST', path: '/auth/me/avatar', load: () => import('./auth.ts').then(module => module.meAvatar)},
  {method: 'GET', path: '/auth/sync-passphrase', load: () => import('./auth.ts').then(module => module.syncPassphrase)},
  {method: 'POST', path: '/session/for-chrome/:sessionId/open-folder', load: () => import('./library.ts').then(module => module.openFolder)},
  {method: 'POST', path: '/session/for-chrome/stop-all', load: () => import('./library.ts').then(module => module.stopAll)},
  {method: 'POST', path: '/session/for-chrome/archive-all-chats', load: () => import('./library.ts').then(module => module.archiveAll)},
  {method: 'POST', path: '/session/for-chrome/resolve-popover-action', load: () => import('./library.ts').then(module => module.resolvePopoverAction)},
  {method: 'POST', path: '/voc/feedback', load: () => import('./feedback.ts').then(module => module.notOffered)},
  {method: 'GET', path: '/help/:file', load: () => import('./help.ts').then(module => module.help)},
  {method: 'GET', path: '/agent/for-chrome/avatar', load: () => import('./agent.ts').then(module => module.avatar)},
];
