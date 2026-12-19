/** A message's text, whether the transcript stored a string or content parts. */
export function textContent(message: {content?: unknown}): string {
  const {content} = message ?? {};
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text as string).join('') : '';
}

type Source = {id: string; url: string; title?: string; [key: string]: unknown};
const isSource = (value: unknown): value is Source => !!value && typeof value === 'object' && typeof (value as Source).id === 'string' && typeof (value as Source).url === 'string';

/** Tool details are authoritative. Earlier web search tools stored their source list in the result text. */
export function getCitationSources(message: {toolName?: unknown; content?: unknown; details?: unknown}): Source[] {
  const sources = (message.details as {sources?: unknown} | undefined)?.sources;
  if (Array.isArray(sources)) return sources.filter(isSource);
  if (message.toolName !== 'websearch') return [];
  try {
    const parsed = JSON.parse(textContent(message)) as {sources?: unknown; results?: unknown};
    const listed = parsed.sources ?? parsed.results;
    return Array.isArray(listed) ? listed.flatMap(source => {
      if (isSource(source)) return [source];
      if (typeof source?.source_id !== 'string' || typeof source.url !== 'string') return [];
      return [{...source, id: source.source_id} as Source];
    }) : [];
  } catch {
    return [];
  }
}
