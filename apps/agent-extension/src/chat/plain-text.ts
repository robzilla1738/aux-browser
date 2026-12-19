
/** The text a reader sees once `markdown` is drawn, on one line: no fences, rules, table edges, quote, heading or list
 * marks, emphasis or code ticks, inline tags (a reply's `<citation refs=…>`, even one a cut preview ends inside) and links as their text. An underscore inside a
 * word (`subagent_wait`) is kept. */
export function plainText(markdown: string): string {
  return markdown
    .replace(/^ {0,3}(?:```|~~~).*$/gm, ' ')
    .replace(/^ {0,3}(?:[-*_] *){3,}$/gm, ' ')
    .replace(/^ {0,3}\|.*$/gm, row => (/^[\s|:-]+$/.test(row) ? ' ' : row.replaceAll('|', ' ')))
    .replace(/^ {0,3}(?:> ?|(?:#{1,6}|[-*+]|\d+[.)]) +)+/gm, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<(https?:\/\/[^\s>]+)>/g, '$1')
    .replace(/<\/?(?:航(?=citation))?[a-z][\w-]*(?:\s[^<>]*)?\/?>/gi, '')
    // A preview cut short can end inside a tag (`<citation refs="1Ag…`): that tail is a mark, not words.
    .replace(/<\/?(?:航(?=citation))?[a-z][\w-]*(?:\s[^<>]*)?$/i, '')
    .replace(/\*+|~~|`+|(?<![\p{L}\p{N}_])_+|_+(?![\p{L}\p{N}_])/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}
