/* See THIRD_PARTY.md for applicable source credits. */
import {messageKey, type Message} from '../messages.ts';

const dismissed = new Set<string>();

/** The latest reply's suggestion, by the chat's id and that reply's key, unless something followed it or it was dismissed. */
export function suggestionOf(chatId: string, messages: readonly Message[]): {key: string; text: string} | undefined {
  const last = messages.findLast(message => message.role === 'assistant' || message.role === 'user' || message.role === 'steering');
  const text = last?.role === 'assistant' && last.stopReason === 'stop' && typeof last.auxSuggestion === 'string' ? last.auxSuggestion.trim() : '';
  if (!text || !last) return undefined;
  const key = `${chatId}\n${messageKey(last)}`;
  return dismissed.has(key) ? undefined : {key, text};
}

export const dismissSuggestion = (key: string): void => void dismissed.add(key);
