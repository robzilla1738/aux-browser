
export type Source = {id: string; url: string; title?: string; publishDate?: string; excerpt?: string};

const isText = (value: unknown): value is string => typeof value === 'string';

/** A tool result's sources: its `details.sources`, else for `websearch` its text's JSON `results`. Only entries with a text id and url. */
export function sourcesOf(tool: {name: string; details: Record<string, unknown> | undefined; text: string}): Source[] {
  const given = tool.details?.sources;
  if (Array.isArray(given))
    return given.flatMap(entry => {
      const {id, url, title, publishDate, excerpt} = (entry ?? {}) as Record<string, unknown>;
      return isText(id) && isText(url) ? [{id, url, ...(isText(title) ? {title} : {}), ...(isText(publishDate) ? {publishDate} : {}), ...(isText(excerpt) ? {excerpt} : {})}] : [];
    });
  if (tool.name !== 'websearch') return [];
  let results: unknown;
  try {
    results = (JSON.parse(tool.text) as {results?: unknown}).results;
  } catch {
    return [];
  }
  if (!Array.isArray(results)) return [];
  return results.flatMap(entry => {
    const {source_id: id, url, title, publish_date: publishDate, excerpts} = (entry ?? {}) as Record<string, unknown>;
    const excerpt = Array.isArray(excerpts) && isText(excerpts[0]) ? excerpts[0] : undefined;
    return isText(id) && isText(url) ? [{id, url, ...(isText(title) ? {title} : {}), ...(isText(publishDate) ? {publishDate} : {}), ...(excerpt ? {excerpt} : {})}] : [];
  });
}

/** Sources by id; each is also known as `<id>#1`. */
export function sourceIndex(sources: readonly Source[]): Record<string, Source> {
  const index: Record<string, Source> = {};
  for (const source of sources) index[source.id] = index[`${source.id}#1`] = source;
  return index;
}

/** A citation's refs: split on commas, trimmed, duplicates dropped. */
export const refsOf = (refs: string | undefined): string[] => [...new Set((refs ?? '').split(',').map(ref => ref.trim()).filter(Boolean))];

/**
 * Answer text with citations in the one form the renderer reads: the private-use form (U+E200 `citation refs="…"`
 * U+E201) becomes an empty citation after the text, and `<quote>` tags inside a citation go.
 */
export function normalisedCitations(text: string): string {
  return text
    // Some providers prefix the citation tag name with 航. Restore the tag, preserving its source IDs.
    .replace(/<(\/?)航citation(?=\s+refs=|>)/g, '<$1citation')
    .replace(/\s*citation\s+refs=(["'])(.*?)\1\s*/g, (_, _quote: string, refs: string) => `<citation refs="${refs}"></citation>`)
    .replace(/<citation\b([^>]*)>([\s\S]*?)<\/citation>/g, (_, attributes: string, inside: string) => `<citation${attributes}>${inside.replace(/<\/?quote\b[^>]*>/g, '')}</citation>`);
}

/** Copying an answer: each citation becomes a Markdown link to its first source, or its text alone. */
export function copiedText(text: string, sources: Readonly<Record<string, Source>>): string {
  return normalisedCitations(text).replace(/<citation\b[^>]*?\brefs=(["'])(.*?)\1[^>]*>([\s\S]*?)<\/citation>/g, (_, _quote: string, refs: string, inside: string) => {
    const first = refsOf(refs).map(ref => sources[ref]).find(Boolean);
    return first && inside ? `[${inside}](${first.url})` : inside;
  });
}

/** A source's site: its host without `www.`. */
export const siteOf = (url: string): string => (URL.canParse(url) ? new URL(url).host.replace(/^www\./, '') : url);
