/** Small helpers every prompt module shares. Nothing here reads a clock, a file or the environment:
 * a prompt is a pure function of what it is given, so the same inputs always give the same bytes. */

const encoder = new TextEncoder();

export const bytes = (text: string): number => encoder.encode(text).length;

/** Estimated tokens, by the inventory's rule: characters ÷ 4, rounded up. */
export const tokens = (text: string): number => Math.ceil(text.length / 4);

type Part = string | false | null | undefined;

/** Lines joined with one newline; empty and absent parts leave no gap. */
export const lines = (...parts: readonly Part[]): string => parts.filter((part): part is string => typeof part === 'string' && part !== '').join('\n');

/** Blocks joined with one blank line; empty and absent parts leave no gap. */
export const blocks = (...parts: readonly Part[]): string => parts.filter((part): part is string => typeof part === 'string' && part !== '').join('\n\n');

/** A value placed inside a prompt on one line: control characters and line breaks become spaces, so a
 * page title, a file name or a channel name can never start a new instruction line. */
export const oneLine = (value: string, max = 200): string => {
  const flat = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  return [...flat].length > max ? `${[...flat].slice(0, max - 1).join('')}…` : flat;
};

/** A bulleted list, one item a line. */
export const bullets = (items: readonly string[]): string => items.map(item => `- ${item}`).join('\n');
