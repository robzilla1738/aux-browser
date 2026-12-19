
export type MemorySaved = {
  /** How many memories were saved, where the summary says. */
  count?: number;
  /** Each saved memory's title, or the summary itself when it has no known shape. */
  titles: string[];
};

const SEVERAL = /^Saved (\d+) memories(?::\s*([\s\S]*))?$/;
const ONE = /^Saved:\s*([\s\S]+)$/;

/** The run's saved memories, or undefined when the update saved nothing worth showing. */
export function memorySaved(summary: string, files: readonly string[]): MemorySaved | undefined {
  const text = summary.trim() === 'NONE' ? '' : summary.trim();
  if (!text && !files.length) return undefined;
  const several = SEVERAL.exec(text);
  if (several) return {count: Number(several[1]), titles: (several[2] ?? '').split(/;\s+/).map(title => title.trim()).filter(Boolean)};
  const one = ONE.exec(text);
  if (one) return {count: 1, titles: [one[1]!.trim()]};
  return {titles: text ? [text] : []};
}
