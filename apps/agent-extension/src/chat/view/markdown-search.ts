// Parse offscreen text by the same Markdown and HTML rules used by MarkdownRenderer.
import type {Root, RootContent} from 'hast';
import remarkParse from 'remark-parse';
import remarkRehype from 'remark-rehype';
import {defaultRemarkPlugins, normalizeHtmlIndentation} from 'streamdown';
import {unified} from 'unified';
import {normalisedCitations} from '../citations.ts';
import {SEARCH_BLOCK_TAGS} from './find.ts';
import {imagePresentation, isHeldImage, REHYPE, VISUAL_FENCE} from './markdown-presentation.ts';

const parser = unified()
  .use(remarkParse)
  .use(Object.values(defaultRemarkPlugins))
  .use(remarkRehype, {allowDangerousHtml: true})
  .use(REHYPE)
  .freeze();
const blockTags = new Set<string>(SEARCH_BLOCK_TAGS);

export function markdownText(markdown: string): string {
  const source = normalizeHtmlIndentation(normalisedCitations(markdown));
  const tree = parser.runSync(parser.parse(source));
  const text: string[] = [];
  const visit = (node: Root | RootContent) => {
    if (node.type === 'text') {
      text.push(node.value);
      return;
    }
    if (node.type === 'root') {
      node.children.forEach(visit);
      return;
    }
    if (node.type !== 'element' || node.properties.hidden || String(node.properties.ariaHidden) === 'true' || node.tagName === 'source') return;
    if (node.tagName === 'img') {
      const {src, alt} = node.properties;
      if (isHeldImage(src)) return;
      const {words, address} = imagePresentation(src, alt);
      text.push(words || address || '');
      return;
    }
    const language = node.properties.className;
    if (node.tagName === 'code' && Array.isArray(language) && language.includes(`language-${VISUAL_FENCE}`)) return;
    const block = blockTags.has(node.tagName);
    if (block) text.push(' ');
    node.children.forEach(visit);
    if (block) text.push(' ');
  };
  visit(tree);
  return text.join('');
}
