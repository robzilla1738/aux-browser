import {draftFence} from '../drafts/draft.ts';

type Node = {type: string; tagName?: string; value?: string; properties?: Record<string, unknown>; children?: Node[]};

const PROSE = new Set(['', 'text', 'txt', 'plain', 'plaintext', 'prose', 'markdown', 'md']);
const LANGUAGE = /^language-(.+)$/;

const textOf = (node: Node): string => (node.type === 'text' ? (node.value ?? '') : (node.children ?? []).map(textOf).join(''));

/** The fence's language as its class names it, or '' for a fence without one. */
function languageOf(code: Node): {language: string; at: number; names: unknown[]} {
  const names = Array.isArray(code.properties?.className) ? (code.properties.className as unknown[]) : [];
  const at = names.findIndex(name => typeof name === 'string' && LANGUAGE.test(name));
  return {language: at < 0 ? '' : LANGUAGE.exec(names[at] as string)![1]!, at, names};
}

export function codeFences() {
  const walk = (node: Node, parent?: Node) => {
    if (node.type === 'element' && node.tagName === 'code' && parent?.tagName === 'pre') {
      const {language, at, names} = languageOf(node);
      const fence = draftFence(language);
      if (fence && fence !== language) node.properties = {...node.properties, className: names.map((name, index) => (index === at ? `language-${fence}` : name))};
      const lines = textOf(node).replace(/\n+$/, '').split('\n').length;
      if (!fence && (PROSE.has(language.toLowerCase()) || lines <= 1)) {
        const meta = typeof node.properties?.metastring === 'string' ? node.properties.metastring : '';
        if (!/\bnoLineNumbers\b/.test(meta)) node.properties = {...node.properties, metastring: `${meta} noLineNumbers`.trim()};
      }
      return;
    }
    for (const child of node.children ?? []) walk(child, node);
  };
  return (tree: Node) => walk(tree);
}
