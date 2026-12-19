import {settingsChatContext, type ChatEnv} from '../chat-context.ts';
import {t} from '../../strings/t.ts';

/** Start separately so routine setup never consumes the current chat or draft. */
export async function createRoutineChat(env: ChatEnv) {
  const context = await settingsChatContext(env);
  return context.create(t('Set up a routine'), t('Help me set up a routine in this chat. Start by asking what I want it to do. Ask for any missing details one at a time in plain chat. Let me customize the schedule, instructions, access and notifications.'));
}
