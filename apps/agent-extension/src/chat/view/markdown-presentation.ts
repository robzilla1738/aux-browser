import {defaultRehypePlugins, type StreamdownProps} from 'streamdown';
import {inlineCodeKinds} from './inline-code-kind.ts';
import {codeFences} from './code-fences.ts';

/** `<citation refs="…">` passes the sanitizer and is drawn as a cited passage with its source chip (6.2). */
export const CITATION_TAGS = {citation: ['refs']};
/** A picture written into the reply as a `data:` address is drawn up to this many characters (about 1.5 MB of image):
 * past it the page would hold megabytes of text to show one picture. */
export const HELD_IMAGE_LIMIT = 2_000_000;
/** A picture the chat may draw by itself: one whose bytes are already here, so drawing it asks no one for anything. Any other
 * address would be fetched as the reply renders, with whatever the address carries. */
export const isHeldImage = (src: unknown): src is string => typeof src === 'string' && src.length <= HELD_IMAGE_LIMIT && /^(?:data:image\/|blob:)/i.test(src.trim());

type HastNode = {type: string; tagName?: string; value?: string; properties?: Record<string, unknown>; children?: HastNode[]};

const MATH_TOKEN = /\$\$([\s\S]+?)\$\$|(?<!\\)\$(?!\s)((?:[^$\n]|\\\$)+?)(?<!\s)\$(?![\d$])/g;
const FOOTNOTE_REF_TOKEN = /\[\^([^\]\s]+)\](?!:)/g;
const SKIP_MATH_TAGS = new Set(['code', 'pre', 'script', 'style', 'aux-math']);

/** Splits `$...$` and `$$...$$` inside HAST text nodes (outside code/pre) into `<aux-math>` elements for KaTeX rendering. */
export function katexMathNodes() {
  const splitText = (value: string): HastNode[] | null => {
    if (!value.includes('$')) return null;
    MATH_TOKEN.lastIndex = 0;
    const out: HastNode[] = [];
    let cursor = 0;
    for (let match = MATH_TOKEN.exec(value); match; match = MATH_TOKEN.exec(value)) {
      if (match.index > cursor) out.push({type: 'text', value: value.slice(cursor, match.index)});
      const isDisplay = match[1] !== undefined;
      const tex = (isDisplay ? match[1]! : match[2]!.replace(/\\\$/g, '$')).trim();
      out.push({
        type: 'element',
        tagName: 'aux-math',
        properties: {tex, display: isDisplay ? 'true' : 'false'},
        children: [{type: 'text', value: tex}],
      });
      cursor = match.index + match[0].length;
    }
    if (!out.length) return null;
    if (cursor < value.length) out.push({type: 'text', value: value.slice(cursor)});
    return out;
  };

  const walk = (node: HastNode) => {
    if (!node.children || (node.type === 'element' && node.tagName && SKIP_MATH_TAGS.has(node.tagName))) return;
    let changed = false;
    const next: HastNode[] = [];
    for (const child of node.children) {
      if (child.type === 'text' && typeof child.value === 'string') {
        const parts = splitText(child.value);
        if (parts) {
          next.push(...parts);
          changed = true;
          continue;
        }
      } else {
        walk(child);
      }
      next.push(child);
    }
    if (changed) node.children = next;
  };

  return (tree: HastNode) => walk(tree);
}

/**
 * Replaces `[^id]` references inside a single block's HAST tree with accessible reply-scoped footnote ref links,
 * running after sanitize/harden so extracted footnotes never disable block memoization across the reply.
 */
export function footnoteRefNodes(
  prefix: string,
  footnoteNumbers: Readonly<Record<string, number>>,
  priorCounts: Readonly<Record<string, number>> = {},
) {
  return () => (tree: HastNode) => {
    if (!prefix) return;
    const seen: Record<string, number> = {...priorCounts};
    const splitText = (value: string): HastNode[] | null => {
      if (!value.includes('[^')) return null;
      FOOTNOTE_REF_TOKEN.lastIndex = 0;
      const out: HastNode[] = [];
      let cursor = 0;
      for (let match = FOOTNOTE_REF_TOKEN.exec(value); match; match = FOOTNOTE_REF_TOKEN.exec(value)) {
        const id = match[1]!;
        const number = footnoteNumbers[id];
        if (number === undefined) continue;
        if (match.index > cursor) out.push({type: 'text', value: value.slice(cursor, match.index)});
        const occ = (seen[id] ?? 0) + 1;
        seen[id] = occ;
        const refId = occ === 1 ? `${prefix}fnref-${id}` : `${prefix}fnref-${id}-${occ}`;
        out.push({
          type: 'element',
          tagName: 'sup',
          properties: {},
          children: [
            {
              type: 'element',
              tagName: 'a',
              properties: {
                id: refId,
                href: `#${prefix}fn-${id}`,
                'data-footnote-ref': 'true',
                'aria-describedby': `${prefix}footnote-label`,
              },
              children: [{type: 'text', value: String(number)}],
            },
          ],
        });
        cursor = match.index + match[0].length;
      }
      if (!out.length) return null;
      if (cursor < value.length) out.push({type: 'text', value: value.slice(cursor)});
      return out;
    };

    const walk = (node: HastNode) => {
      if (!node.children || (node.type === 'element' && node.tagName && SKIP_MATH_TAGS.has(node.tagName))) return;
      let changed = false;
      const next: HastNode[] = [];
      for (const child of node.children) {
        if (child.type === 'text' && typeof child.value === 'string') {
          const parts = splitText(child.value);
          if (parts) {
            next.push(...parts);
            changed = true;
            continue;
          }
        } else {
          walk(child);
        }
        next.push(child);
      }
      if (changed) node.children = next;
    };

    walk(tree);
  };
}

// Streamdown's own steps, with two changes. Its sanitizer keeps only web addresses in `src`, so a `data:` picture reached the
// next step with no address and was replaced by that step's English "[Image blocked: …]": `data` is let through for `src`
// (only `img` and `source` carry one here; `source` is never drawn, and MarkdownImage draws only `data:image/`). And an
// address the hardening step refuses is left as its words, not the library's English note.
type Step = [plugin: unknown, options: Record<string, unknown>];
const [sanitize, schema] = defaultRehypePlugins.sanitize as Step, [harden, hardening] = defaultRehypePlugins.harden as Step;
const tags = schema as {tagNames?: string[]; attributes?: Record<string, unknown>; protocols?: Record<string, string[]>};
export const markdownPlugins = (clobberPrefix?: string) => [
  defaultRehypePlugins.raw,
  [sanitize, {...tags, ...(clobberPrefix && {clobberPrefix}), tagNames: [...(tags.tagNames ?? []), ...Object.keys(CITATION_TAGS)], attributes: {...tags.attributes, ...CITATION_TAGS}, protocols: {...tags.protocols, src: [...(tags.protocols?.src ?? []), 'data']}}],
  [harden, {...hardening, imageBlockPolicy: 'text-only', linkBlockPolicy: 'text-only'}],
  // Inline code that names a file is drawn as a path (inline-code-kind.ts).
  inlineCodeKinds,
  // A draft card's fence by its card's name, and no line numbers on prose or a single line (code-fences.ts).
  codeFences,
  // Inline and display KaTeX math outside code blocks.
  katexMathNodes,
] as NonNullable<StreamdownProps['rehypePlugins']>;
export const REHYPE = markdownPlugins();

/** The visible label and safe destination of a Markdown image that renders as text or as a link. */
export function imagePresentation(src: unknown, alt: unknown) {
  const words = typeof alt === 'string' ? alt : '';
  const address = typeof src === 'string' && /^https?:\/\//i.test(src.trim()) ? src.trim() : undefined;
  return {words, address};
}

export const VISUAL_FENCE = 'visual';
export const MERMAID_FENCE = 'mermaid';
