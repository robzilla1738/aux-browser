// One explicit launcher question. A retry reuses the exact request in case the daemon
// accepted it before the reply was lost. The existing composer's draft stays separate.
import {newChatModel, type AvailableModel} from '../chat/composer/models.ts';
import {noModelPointer} from '../chat/composer/no-model.ts';
import type {ChatHandoff} from '../chat/session/handoff.ts';
import type {Chat, Session} from '../chat/session/store.ts';
import type {Binding, BrowserBinding} from '../platform/binding.ts';
import type {Daemon} from '../platform/daemon.ts';

/** `chat` is the new chat the question starts as: its request is the one its composer would send for this text. */
export function launcherQuestion(text: string, chat: Chat, daemon: Daemon, origin: (binding: Binding) => Promise<BrowserBinding | undefined>) {
  const requestId = crypto.randomUUID();
  async function prepare() {
    const binding = await daemon.binding();
    const {accountId} = binding;
    const [available, browserBinding, composed] = await Promise.all([
      daemon.query('models.listAvailable', {accountId}) as Promise<AvailableModel[]>,
      origin(binding),
      chat.newChatRequest(text),
    ]);
    if (!available.length) throw new Error(noModelPointer());
    const request = {
      accountId, requestId, trigger: {type: 'user', source: 'mini-popup'}, ...composed,
      model: newChatModel(available, composed.model),
      ...(browserBinding ? {browserBinding} : {}),
    };
    return {request, models: available};
  }
  let prepared: Awaited<ReturnType<typeof prepare>> | undefined;
  return async (): Promise<ChatHandoff> => {
    prepared ??= await prepare();
    const {request, models} = prepared;
    const session = await daemon.mutate('sessions.createAndPrompt', request) as Session;
    return {accountId: String(request.accountId), session, models, messages: request.message, at: request.message.at(-1)!.timestamp};
  };
}
