// Parsing and display helpers for inter-agent messages (`kind: 'agent_message'` and legacy raw `<aux_agent_message>` blocks).
import type {SystemMessage} from '../messages.ts';

export type ParsedAgentMessage = {
  sender: string;
  context?: string;
  fromId?: string;
  relation?: string;
  body: string;
};

const AGENT_TAG = /<aux_agent_message\b([^>]*)>([\s\S]*?)<\/aux_agent_message>/i;
const AGENT_TAG_GLOBAL = /<aux_agent_message\b[^>]*>[\s\S]*?<\/aux_agent_message>/gi;
const ATTR = /([A-Za-z_:][-A-Za-z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`]+))/g;
const AGENT_NOTICE = /^\s*This message is from another agent, not the user\.[^\n]*$/gim;

function parseAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const match of raw.matchAll(ATTR)) {
    const key = match[1]?.toLowerCase();
    const value = match[2] ?? match[3] ?? match[4] ?? '';
    if (key) attrs[key] = value.trim();
  }
  return attrs;
}

function splitTitle(raw: string): {sender: string; context?: string} {
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (!clean || clean === 'Untitled') return {sender: ''};
  const sep = clean.indexOf(' · ');
  if (sep <= 0) return {sender: clean};
  const sender = clean.slice(0, sep).trim();
  const context = clean.slice(sep + 3).trim();
  return context ? {sender, context} : {sender};
}

function stripNotice(text: string): string {
  return text.replace(AGENT_NOTICE, '').trim();
}

function firstString(record: Record<string, unknown> | undefined, keys: readonly string[]): string {
  if (!record) return '';
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

/** Parses a raw `<aux_agent_message ...>body</aux_agent_message>` envelope, stripping XML tags and internal notice boilerplate. */
export function parseRawAgentMessage(raw: string): ParsedAgentMessage | undefined {
  const match = AGENT_TAG.exec(raw);
  if (!match) return undefined;
  const attrs = parseAttributes(match[1] ?? '');
  const inner = stripNotice(match[2] ?? '');
  const outside = stripNotice(raw.replace(AGENT_TAG_GLOBAL, ''));
  const body = [inner, outside].filter(Boolean).join('\n\n');
  const fromId = attrs.from || undefined;
  const relation = attrs.relation || undefined;
  const titled = splitTitle(attrs.title ?? '');
  const sender = titled.sender || fromId || '';
  return {
    sender,
    ...(titled.context ? {context: titled.context} : {}),
    ...(fromId ? {fromId} : {}),
    ...(relation ? {relation} : {}),
    body,
  };
}

/** True when the entire text is a raw `<aux_agent_message>` envelope (plus optional boilerplate) with no user-authored text outside it. */
export function isWrappedAgentMessage(raw: string): boolean {
  if (!AGENT_TAG.test(raw)) return false;
  return stripNotice(raw.replace(AGENT_TAG_GLOBAL, '')) === '';
}

/** Extracts clean sender metadata and body from a `system-message` (`agent_message` or legacy wrapped text), handling both structured metadata and raw XML. */
export function parseSystemAgentMessage(message: Pick<SystemMessage, 'content' | 'metadata'>): ParsedAgentMessage {
  const meta = message.metadata;
  const raw = message.content ?? '';
  const parsed = parseRawAgentMessage(raw);
  const metaTitle = firstString(meta, ['fromName', 'sender', 'agent', 'fromTitle', 'title']);
  const metaContext = firstString(meta, ['swarmTitle', 'context']);
  const metaFromId = firstString(meta, ['fromSessionId', 'from']);
  const metaRelation = firstString(meta, ['relation']);
  const metaText = typeof meta?.text === 'string' ? meta.text : undefined;

  const titled = splitTitle(metaTitle);
  const fullMetaTitle = splitTitle(firstString(meta, ['fromTitle', 'title']));
  const sender = titled.sender || parsed?.sender || metaFromId || parsed?.fromId || '';
  const context = titled.context || metaContext || fullMetaTitle.context || parsed?.context || undefined;
  const fromId = metaFromId || parsed?.fromId || undefined;
  const relation = metaRelation || parsed?.relation || undefined;

  let body: string;
  if (metaText !== undefined) {
    body = parseRawAgentMessage(metaText)?.body ?? stripNotice(metaText);
  } else if (parsed) {
    body = parsed.body;
  } else {
    body = stripNotice(raw);
  }

  return {
    sender,
    ...(context ? {context} : {}),
    ...(fromId ? {fromId} : {}),
    ...(relation ? {relation} : {}),
    body,
  };
}
