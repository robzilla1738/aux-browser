import {AGENT_MESSAGE_NOTICE} from '../prompts/conversion.ts';
import {MESSAGE_AGENT_DELIVERY, MESSAGE_AGENT_FOLLOW_UP} from '../prompts/tools.ts';

/** What every neutralised match becomes. */
export const INJECTION = '[PROMPT_INJECTION_DETECTED]';

const spaced = (word: string) => word.split('').join('\\s*');
// A separator or a name character may be written escaped (`\_`, `\-`), as Markdown has it.
const SEPARATOR = '(?:\\s|[-_]|\\\\[-_])+';
const BOUNDARY = `(?:${spaced('BEGIN')}|${spaced('END')})${SEPARATOR}${spaced('UNTRUSTED')}${SEPARATOR}${spaced('TOOL')}${SEPARATOR}${spaced('OUTPUT')}`;
/** (a) The untrusted-output boundary words, inside `[…]` on one line or bare. */
const BOUNDARIES = new RegExp(`\\[[^\\]\\n]*?${BOUNDARY}[^\\]\\n]*\\]|${BOUNDARY}`, 'gi');
const ENVELOPES = ['system-message', 'system_message', 'system-reminder', 'tools-used-before-summary'];
const ROLES = ['user', 'assistant', 'system', 'developer', 'tool'], ROLE_ENDINGS = ['message', 'messages', 'prompt', 'query', 'input', 'instructions', 'reminder',
  'call', 'calls', 'result', 'results', 'response', 'output', 'use', 'turn'];
const ESCAPED = (character: string) => `(?:\\\\?${character === '-' ? '\\-' : character})`;
const SEP = `\\s*(?:${ESCAPED('_')}|${ESCAPED('-')})\\s*`;
const word = (name: string) => name.split(/([-_])/).map(part => part === '-' || part === '_' ? SEP : spaced(part)).join('');
const ATTRIBUTES = `(?:\\s+[A-Za-z_:][-A-Za-z0-9_:.]*(?:\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s"'<>=\`]+))?)*\\s*\\/?\\s*>`;
const OPEN = '<\\s*\\/?\\s*';
const NAMESPACED = new RegExp(`${OPEN}(?:${spaced('aux')}|${spaced('untrusted')})${SEP}(?:[A-Za-z0-9]|${SEP})*${ATTRIBUTES}`, 'gi');
const ENVELOPE_TAGS = new RegExp(`${OPEN}(?:${ENVELOPES.map(word).join('|')})${ATTRIBUTES}`, 'gi');
const ROLE_TAGS = new RegExp(`${OPEN}(?:${ROLES.map(spaced).join('|')})(?:${SEP}(?:${ROLE_ENDINGS.map(spaced).join('|')}))?${ATTRIBUTES}`, 'g');

export function neutralise(text: string): string {
  return text.replace(BOUNDARIES, INJECTION).replace(NAMESPACED, INJECTION).replace(ENVELOPE_TAGS, INJECTION).replace(ROLE_TAGS, INJECTION)
    .replaceAll('⟨', '‹').replaceAll('⟩', '›');
}

/** `parent` when the recipient was started by the sender; `subagent` when the sender was started by the recipient; a peer has none. */
export type AgentRelation = 'parent' | 'subagent' | undefined;

/** The wrapped message, as the recipient's system message content. */
export function wrapAgentMessage({from, title, relation, text}: {from: string; title: string | null | undefined; relation?: AgentRelation; text: string}): string {
  const safeTitle = neutralise((title ?? '').replace(/\s+/g, ' ').trim()).replaceAll('"', '\'') || 'Untitled';
  return `<aux_agent_message from="${from}" title="${safeTitle}"${relation ? ` relation="${relation}"` : ''}>\n${neutralise(text)}\n</aux_agent_message>\n${AGENT_MESSAGE_NOTICE}`;
}

export {agentLabel, formatAgentList} from './agent-list.ts';

export type Delivery = 'steered' | 'woke' | 'waiting' | 'saved';
/** What follows `Delivered to <id> "<title>": `: `woke` as recorded, the rest the prompt thread's. */
export const DELIVERY_TEXT: Readonly<Record<Delivery, string>> = {...MESSAGE_AGENT_DELIVERY, woke: 'it was idle and is now handling it.'};
/** Added on `steered` or `woke` when the recipient is a chat this chat started. */
export const REPLY_NOTE = MESSAGE_AGENT_FOLLOW_UP;
