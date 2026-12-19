// Pending Markdown markers follow OpenCode patchmark (85951cb086), MIT. See vendor/aux-daemon/namespaces/OPENCODE-LICENSE.txt.
import {unified} from 'unified';
import remarkParse from 'remark-parse';
import {splitPatchmarkBlocks} from './patchmark-stream.ts';
import {withoutMarkers} from './without-markers.ts';

const markdown = unified().use(remarkParse).freeze();
const FENCE = /`{3}|~{3}/;

/** A marker inside code is literal. Ask only about a tail we would otherwise hide, and only parse a
 * nested block when its container determines whether the line is code. Uses PatchmarkStream's fast
 * block boundary scan instead of re-splitting the entire document via Streamdown on every frame. */
export function withoutPendingBlock(text: string): string {
  const kept = withoutMarkers(text);
  if (kept === text) return text;
  const pending = text.slice(kept.length);
  const indented = /^(?: {4}| *\t)/.test(pending);
  if (!indented && !FENCE.test(kept)) return kept;
  const {blocks} = splitPatchmarkBlocks(text, false);
  const block = blocks.at(-1)?.raw ?? '';
  const offset = block.length - pending.replace(/\r\n?/g, '\n').length;
  if (offset < 0) return kept;
  const before = block.slice(0, offset);
  if (!indented && !FENCE.test(before)) return kept;

  // Most code arrives in one top-level fence. Only a potential closer or a container needs the parser.
  const opening = /^ {0,3}(`{3,}|~{3,})[^\n]*\n/.exec(before);
  if (opening && !before.slice(opening[0].length).includes(opening[1]!)) return text;
  let node = markdown.parse(block).children.at(-1);
  while (node?.type === 'list' || node?.type === 'listItem' || node?.type === 'blockquote') node = node.children.at(-1);
  // A list consumes its own indentation before the code node starts. Test the marker itself.
  const marker = offset + pending.search(/\S/);
  const position = node?.type === 'code' ? node.position : undefined;
  return position && position.start.offset! <= marker && marker < position.end.offset! ? text : kept;
}
