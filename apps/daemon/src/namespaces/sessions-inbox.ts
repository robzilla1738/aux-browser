import {z} from 'zod';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import type {Core} from '../trpc/core.ts';
import {recentChats, settledReader} from './chat-stores.ts';

type PopoverModule = typeof import('../engine/popover.ts');
type Waiting = {kind?: string; request?: {scope?: {args?: {command?: unknown; action?: unknown}} & Parameters<PopoverModule['requestInShort']>[0];
  message?: string; label?: string; questions?: {question?: string}[]} | null};
type MenuChat = {status?: string; title?: string | null; suspension?: Waiting | null; error?: {title?: string} | null};

/** What a chat waits for, in a line: the command or action an approval would allow, the review's message, the secret's
 * name, the question, or why it failed. */
export function waitsFor(chat: MenuChat, {requestInShort}: Pick<PopoverModule, 'requestInShort'>): string | undefined {
  const request = chat.status === 'suspended' ? chat.suspension?.request ?? {} : undefined, kind = chat.suspension?.kind;
  const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
  if (request && kind === 'approval') return text(request.scope?.args?.command) ?? text(request.scope?.args?.action) ?? requestInShort(request.scope);
  if (request && kind === 'action-confirmation') return text(request.message);
  if (request && kind === 'secret-request') return text(request.label);
  if (request && kind === 'ask-user-question') return text(request.questions?.[0]?.question);
  return chat.status === 'errored' ? text(chat.error?.title) : undefined;
}

/** A menu bar row's additions: what it waits for, and the popover whose actions `resolve-popover-action` takes. The
 * popover module loads with the agent's code when first asked, as the Library's route loads it (routes/library.ts). */
const describer = (popovers: PopoverModule) => (chat: MenuChat) => {
  const detail = waitsFor(chat, popovers), popover = popovers.chatPopover(chat);
  return {...detail ? {detail} : {}, ...popover ? {popover} : {}};
};

export function inboxProcedures(core: Core, daemon: Daemon, bindings: Bindings, settleMany: (accountId: number, sessionIds: readonly string[], settled: boolean) => Promise<unknown>) {
  const settledOf = settledReader(daemon.data.paths.threadLifecycle);
  return {
    /** Settles (or with `settled: false` unsettles) the chats given, the Library's drag across rows and its Undo:
     * `{settled, changed}`, `changed` the chats this changed. */
    settleMany: core.accountProcedure.meta({method: 'POST', path: '/session/for-chrome/settle'})
      .input(z.object({sessionIds: z.array(z.string().min(1).max(128)).min(1), settled: z.boolean()}))
      .mutation(({ctx, input}) => settleMany(ctx.accountId, input.sessionIds, input.settled)),
    /** The Mac menu bar item's list (stores/recentSessions.mjs `menuBar`): `{needsYou, running, recent, badge, revision}`, or
     * `{unchanged: true, revision}` when asked with the revision it already has. */
    menuBar: core.accountProcedure.meta({method: 'GET', path: '/session/for-chrome/menu-bar'})
      .input(z.object({since: z.union([z.string(), z.number()]).optional()}))
      .query(async ({ctx: {accountId}, input}) => {
        const [popovers, {currentObserver}] = await Promise.all([import('../engine/popover.ts'), import('../computer/index.ts')]);
        return recentChats(daemon, bindings).menuBar(accountId, input.since, settledOf, describer(popovers),
          () => currentObserver(daemon)?.statusMenu(accountId));
      }),
    contextMenu: core.accountProcedure.meta({method: 'POST', path: '/session/for-chrome/context-menu'})
      .input(z.object({command: z.string().uuid()}))
      .mutation(async ({ctx, input}) => {
        const {currentObserver} = await import('../computer/index.ts');
        return {sent: currentObserver(daemon)?.runMenuCommand(ctx.accountId, input.command) ?? false};
      }),
  };
}
