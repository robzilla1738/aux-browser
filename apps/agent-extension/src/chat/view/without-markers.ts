// Pending Markdown markers follow OpenCode patchmark (85951cb086), MIT. See vendor/aux-daemon/namespaces/OPENCODE-LICENSE.txt.
const TABLE_LINE = /^ {0,3}\|/;
/** A fence's first line while its language is still being written (```x-tw…): drawn now, it would be a code block of
 * the wrong language for a frame, and a card's fence (```x-tweet-draft) an empty code block before its card. */
const FENCE_INFO = /^ {0,3}(?:`{3,}[^`\s][^`]*|~{3,}\S.*)$/;

/** A last line that is only a block's marker so far (`-`, `##`, `1.`, `>`, a fence's first backticks, `=`): drawn
 * now, it would be the wrong block for a frame, a rule or a heading made of the paragraph above. */
function isBareMarker(line: string): boolean {
  const mark = line.trim();
  if (!mark || line.length > 12) return false;
  const first = mark[0]!;
  if ('#`~-*_$='.includes(first) && [...mark].every(each => each === first)) return mark.length <= (first === '#' ? 6 : '`~'.includes(first) ? 3 : 2);
  return ['+', '•', '>', '\\['].includes(mark) || /^\d+[.)]?$/.test(mark);
}

/** The text without what would draw as the wrong block: a bare marker on the last line, a table row still being
 * written, and a table's first line before the line under it says it is a table. */
export function withoutMarkers(text: string): string {
  // A partial source tag is never answer text. Hold only its unfinished tail until its delimiter arrives.
  const angle = text.lastIndexOf('<');
  if (angle >= 0 && text.indexOf('>', angle) === -1) {
    const tag = text.slice(angle).replace(/^<\/?航?/, '');
    if ((tag && 'citation'.startsWith(tag)) || /^citation\s+[^<>\n]*$/.test(tag)) text = text.slice(0, angle);
  }
  const marker = text.lastIndexOf('\uE200');
  if (marker >= 0 && text.indexOf('\uE201', marker) === -1) text = text.slice(0, marker);
  const lastBreak = text.lastIndexOf('\n');
  const last = text.slice(lastBreak + 1);
  const kept = last && (isBareMarker(last) || TABLE_LINE.test(last) || FENCE_INFO.test(last)) ? text.slice(0, lastBreak + 1) : text;
  if (!kept.endsWith('\n')) return kept;
  const headerStart = kept.lastIndexOf('\n', kept.length - 2) + 1;
  const header = kept.slice(headerStart, -1);
  if (!TABLE_LINE.test(header)) return kept;
  if (!headerStart) return '';
  const before = kept.lastIndexOf('\n', headerStart - 2) + 1;
  return TABLE_LINE.test(kept.slice(before, headerStart - 1)) ? kept : kept.slice(0, headerStart);
}
